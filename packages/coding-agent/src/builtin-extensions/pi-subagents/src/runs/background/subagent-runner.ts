import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { writeAtomicJson } from "../../shared/atomic-json.ts";
import {
	isDynamicRunnerGroup,
	isParallelGroup,
	type BuiltRunnerSubagentStep as SubagentStep,
} from "../shared/parallel-utils.ts";
import { acquireSessionLease } from "../shared/session-lease.ts";
import { startRunControl } from "./runner-control.ts";
import { runDynamicGroupStep } from "./runner-dynamic-step.ts";
import { finalizeRun } from "./runner-finalize.ts";
import { runParallelGroupStep } from "./runner-parallel-step.ts";
import { runSequentialStep } from "./runner-sequential-step.ts";
import { consumePendingAppendRequests, createRunState, type SubagentRunConfig } from "./runner-state.ts";

export { runSingleStep } from "./runner-single-step.ts";

/** Runs one background run: setup, then each step in order (appended chain steps included), then finalization. */
async function runSubagent(
	config: SubagentRunConfig,
	onWriterProcess?: (writer: { state: "none" | "spawning" } | { state: "running"; pid: number }) => void,
): Promise<void> {
	const run = createRunState(config, onWriterProcess);
	const disposeControlInbox = startRunControl(run);

	while (true) {
		if (run.interrupted || run.timedOut || run.stopped || run.turnBudgetExceeded) break;
		consumePendingAppendRequests(run);
		if (run.stepCursor >= run.steps.length) break;
		const stepIndex = run.stepCursor++;
		const step = run.steps[stepIndex]!;
		const keepGoing = isDynamicRunnerGroup(step)
			? await runDynamicGroupStep(run, step, stepIndex)
			: isParallelGroup(step)
				? await runParallelGroupStep(run, step, stepIndex)
				: await runSequentialStep(run, step as SubagentStep, stepIndex);
		if (!keepGoing) break;
	}

	finalizeRun(run, disposeControlInbox);
}

async function waitForStartupControl(
	controlPath: string,
	token: string,
	action: "ack" | "proceed",
	timeoutMs = 30_000,
): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() <= deadline) {
		if (fs.existsSync(controlPath)) {
			let payload: { action?: unknown; token?: unknown };
			try {
				payload = JSON.parse(fs.readFileSync(controlPath, "utf-8")) as { action?: unknown; token?: unknown };
			} catch (error) {
				throw new Error(
					`Failed to read runner startup control '${controlPath}': ${error instanceof Error ? error.message : String(error)}`,
				);
			}
			if (payload.token !== token)
				throw new Error("Runner startup control token does not match the acquired session lease.");
			if (payload.action === action) return;
			if (payload.action !== "ack" && payload.action !== "proceed")
				throw new Error("Runner startup control action is invalid.");
		}
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
	throw new Error(`Timed out after ${timeoutMs}ms waiting for runner startup control '${action}'.`);
}

async function runConfiguredSubagent(config: SubagentRunConfig): Promise<void> {
	let lease: ReturnType<typeof acquireSessionLease> | undefined;
	let startupCommitted = config.revivalLease === undefined;
	const startupPath = path.join(config.asyncDir, "runner-startup.json");
	const startupAckPath = path.join(config.asyncDir, "runner-startup-ack.json");
	const startupProceedPath = path.join(config.asyncDir, "runner-startup-proceed.json");
	const releaseOnExit = (): void => {
		try {
			lease?.release();
		} catch {
			// Exit cleanup is best effort; a dead-owner lease is reclaimed on the next revival.
		}
	};
	process.once("exit", releaseOnExit);
	try {
		if (config.revivalLease) {
			lease = acquireSessionLease(config.revivalLease);
			writeAtomicJson(startupPath, {
				state: "ready",
				token: lease.owner.token,
				pid: process.pid,
				owner: lease.owner,
			});
			await waitForStartupControl(startupAckPath, lease.owner.token, "ack");
			writeAtomicJson(startupPath, { state: "acknowledged", token: lease.owner.token, pid: process.pid });
			await waitForStartupControl(startupProceedPath, lease.owner.token, "proceed");
			startupCommitted = true;
			for (const controlPath of [startupAckPath, startupProceedPath]) {
				try {
					fs.rmSync(controlPath, { force: true });
				} catch {
					// Startup control cleanup is best effort after the parent commits the run.
				}
			}
		}
		await runSubagent(config, lease ? (writer) => lease!.updateWriter(writer) : undefined);
	} catch (error) {
		if (config.revivalLease && !startupCommitted) {
			try {
				writeAtomicJson(startupPath, {
					state: "error",
					pid: process.pid,
					error: error instanceof Error ? error.message : String(error),
				});
			} catch {
				// The parent will time out and terminate this runner if the handshake cannot be written.
			}
		}
		throw error;
	} finally {
		process.off("exit", releaseOnExit);
		if (lease) {
			try {
				lease.release();
			} catch (error) {
				console.error("Failed to release session revival lease:", error);
			}
		}
	}
}

function startConfiguredSubagent(config: SubagentRunConfig): void {
	runConfiguredSubagent(config).catch((runErr) => {
		console.error("Subagent runner error:", runErr);
		process.exit(1);
	});
}

function main(): void {
	const configArg = process.argv[2];
	if (configArg) {
		try {
			const configJson = fs.readFileSync(configArg, "utf-8");
			const config = JSON.parse(configJson) as SubagentRunConfig;
			try {
				fs.unlinkSync(configArg);
			} catch {
				// Temp config cleanup is best effort.
			}
			startConfiguredSubagent(config);
		} catch (err) {
			console.error("Subagent runner error:", err);
			process.exit(1);
		}
	} else {
		let input = "";
		process.stdin.setEncoding("utf-8");
		process.stdin.on("data", (chunk) => {
			input += chunk;
		});
		process.stdin.on("end", () => {
			try {
				const config = JSON.parse(input) as SubagentRunConfig;
				startConfiguredSubagent(config);
			} catch (err) {
				console.error("Subagent runner error:", err);
				process.exit(1);
			}
		});
	}
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
