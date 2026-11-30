import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it } from "vitest";

const runnerPath = join(
	dirname(fileURLToPath(import.meta.url)),
	"../src/builtin-extensions/pi-subagents/src/runs/background/subagent-runner.ts",
);
const jitiCli = join(dirname(createRequire(import.meta.url).resolve("jiti/package.json")), "lib/jiti-cli.mjs");
const handoff = "Your final output will be handed to the next agent.";

const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

// The async-execution config for a 2-step chain, written to the runner as async-execution does.
it("tells every async chain child but the last that its output is handed on", async () => {
	const dir = mkdtempSync(join(tmpdir(), "lunr-async-handoff-"));
	dirs.push(dir);
	const prompts = join(dir, "prompts");
	writeFileSync(
		join(dir, "package.json"),
		JSON.stringify({ name: "@earendil-works/pi-coding-agent", bin: "child.cjs" }),
	);
	// The fake child records its task argument and ends its turn.
	writeFileSync(
		join(dir, "child.cjs"),
		`const fs=require('node:fs');fs.mkdirSync(${JSON.stringify(prompts)},{recursive:true});fs.writeFileSync(require('node:path').join(${JSON.stringify(prompts)},String(process.pid)),process.argv.at(-1));console.log(JSON.stringify({type:'message_end',message:{role:'assistant',content:[{type:'text',text:'done'}],stopReason:'stop'}}));`,
	);
	const step = (agent: string, task: string) => ({
		agent,
		task,
		permissions: "read-only",
		inheritProjectContext: true,
		inheritSkills: false,
	});
	const resultPath = join(dir, "result.json");
	const configPath = join(dir, "config.json");
	writeFileSync(
		configPath,
		JSON.stringify({
			id: "async-handoff",
			steps: [step("First", "Inspect"), step("Last", "Report {previous}")],
			resultPath,
			cwd: dir,
			placeholder: "{previous}",
			asyncDir: join(dir, "async"),
			artifactConfig: { enabled: false },
			piPackageRoot: dir,
			piArgv1: join(dir, "child.cjs"),
			resultMode: "chain",
		}),
	);
	const exitCode = await new Promise<number | null>((resolve) => {
		spawn(process.execPath, [jitiCli, runnerPath, configPath], { cwd: dir, stdio: "ignore" }).on("close", resolve);
	});
	expect(exitCode).toBe(0);
	expect(existsSync(resultPath)).toBe(true);
	const tasks = readdirSync(prompts).map((file) => readFileSync(join(prompts, file), "utf-8"));
	expect(tasks).toHaveLength(2);
	const first = tasks.find((task) => task.includes("Inspect"));
	const last = tasks.find((task) => task.includes("Report"));
	expect(first).toContain(handoff);
	expect(last).not.toContain(handoff);
}, 60_000);
