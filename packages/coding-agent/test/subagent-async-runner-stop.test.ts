import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it } from "vitest";
import { requestAsyncStop } from "../src/builtin-extensions/pi-subagents/src/runs/background/control-channel.ts";

const runnerPath = join(
	dirname(fileURLToPath(import.meta.url)),
	"../src/builtin-extensions/pi-subagents/src/runs/background/subagent-runner.ts",
);
const jitiCli = join(dirname(createRequire(import.meta.url).resolve("jiti/package.json")), "lib/jiti-cli.mjs");

const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

// A stop request reaches the runner while its step's child is still running: the run, the step and the result file all say stopped.
it("stops an async run whose step is still running", async () => {
	const dir = mkdtempSync(join(tmpdir(), "lunr-async-stop-"));
	dirs.push(dir);
	writeFileSync(
		join(dir, "package.json"),
		JSON.stringify({ name: "@earendil-works/pi-coding-agent", bin: "child.cjs" }),
	);
	// The fake child never answers, so only the stop ends the step.
	writeFileSync(join(dir, "child.cjs"), "setInterval(() => {}, 1000);");
	const asyncDir = join(dir, "async");
	const resultPath = join(dir, "result.json");
	const configPath = join(dir, "config.json");
	writeFileSync(
		configPath,
		JSON.stringify({
			id: "async-stop",
			steps: [
				{
					agent: "Worker",
					task: "Wait",
					permissions: "read-only",
					inheritProjectContext: true,
					inheritSkills: false,
				},
			],
			resultPath,
			cwd: dir,
			placeholder: "{previous}",
			asyncDir,
			artifactConfig: { enabled: false },
			piPackageRoot: dir,
			piArgv1: join(dir, "child.cjs"),
			resultMode: "single",
		}),
	);
	const runner = spawn(process.execPath, [jitiCli, runnerPath, configPath], { cwd: dir, stdio: "ignore" });
	const exited = new Promise<number | null>((resolve) => runner.on("close", resolve));
	const statusPath = join(asyncDir, "status.json");
	const deadline = Date.now() + 30_000;
	while (!(existsSync(statusPath) && JSON.parse(readFileSync(statusPath, "utf-8")).steps[0].status === "running")) {
		if (Date.now() > deadline) throw new Error("the step never started");
		await new Promise((resolve) => setTimeout(resolve, 50));
	}
	requestAsyncStop(asyncDir);

	expect(await exited).toBe(0);
	const result = JSON.parse(readFileSync(resultPath, "utf-8"));
	expect(result).toMatchObject({
		state: "stopped",
		stopped: true,
		success: false,
		exitCode: 1,
		error: "Subagent stopped by user.",
	});
	const status = JSON.parse(readFileSync(statusPath, "utf-8"));
	expect(status.state).toBe("stopped");
	expect(status.steps[0]).toMatchObject({ status: "stopped", stopped: true });
	const events = readFileSync(join(asyncDir, "events.jsonl"), "utf-8")
		.trim()
		.split("\n")
		.map((line) => JSON.parse(line).type);
	expect(events).toEqual(
		expect.arrayContaining(["subagent.run.stopped", "subagent.step.stopped", "subagent.run.completed"]),
	);
}, 60_000);
