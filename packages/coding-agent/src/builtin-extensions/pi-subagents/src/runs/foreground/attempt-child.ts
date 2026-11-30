// The child process of one foreground model attempt: its spawn, the flags and timers its handlers share,
// and the signal, drain, detach, finish and progress-update helpers that act on it.
import { spawn } from "node:child_process";
import { createChildEventDecoder } from "../../../../../core/subagent-event-transport.ts";
import { createJsonlWriter } from "../../shared/jsonl-writer.ts";
import { getSubagentDepthEnv } from "../../shared/types.ts";
import { getFinalOutput } from "../../shared/utils.ts";
import { type ChildWatchdogStateSnapshot, childWatchdogIsActive } from "../../watchdog/child-status.ts";
import type { ChildLifecycleAction } from "../shared/child-protocol.ts";
import { createMutatingFailureState } from "../shared/long-running-guard.ts";
import { getPiSpawnCommand } from "../shared/pi-spawn.ts";
import {
	type AttemptState,
	appendRecentOutput,
	drainPendingControlEvents,
	snapshotProgress,
	snapshotResult,
} from "./attempt-state.ts";

// If the child emits a terminal assistant stop but never exits,
// give it a short grace period to flush naturally, then clean it up.
const FINAL_STOP_GRACE_MS = 1000;
const HARD_KILL_MS = 3000;

/** Fields the child's handlers reassign. Read them from `run`, never from a destructured copy. */
interface ChildRunFlags {
	spawned: boolean;
	processClosed: boolean;
	settled: boolean;
	detached: boolean;
	intercomStarted: boolean;
	assistantError?: string;
	removeAbortListener?: () => void;
	removeInterruptListener?: () => void;
	unsubscribeIntercomDetach?: () => void;
	clearStdioGuard?: () => void;
	activityTimer?: NodeJS.Timeout;
	timeoutTimer?: NodeJS.Timeout;
	timeoutTerminationTimer?: NodeJS.Timeout;
	timeoutHardKillTimer?: NodeJS.Timeout;
	turnBudgetSoftReached: boolean;
	turnBudgetTerminationTimer?: NodeJS.Timeout;
	turnBudgetHardKillTimer?: NodeJS.Timeout;
	protocolHardKillTimer?: NodeJS.Timeout;
	cancellationHardKillTimer?: NodeJS.Timeout;
	interruptTerminationTimer?: NodeJS.Timeout;
	terminationCheckTimer?: NodeJS.Timeout;
	terminationUnconfirmedReported: boolean;
	childExited: boolean;
	forcedTerminationSignal: boolean;
	cleanTerminalAssistantStopReceived: boolean;
	agentSettledReceived: boolean;
	finalDrainTimer?: NodeJS.Timeout;
	finalHardKillTimer?: NodeJS.Timeout;
	watchdogTailTimer?: NodeJS.Timeout;
	childWatchdogState?: ChildWatchdogStateSnapshot;
	activeLongRunningNotified: boolean;
	pendingToolResult?: { tool: string; path?: string; mutates: boolean; startedAt?: number };
}

export type ChildRun = ReturnType<typeof createChildRun>;

/** Spawns the attempt's child. `resolve` settles the attempt with an exit code once, through `finish`. */
export function createChildRun(attempt: AttemptState, resolve: (code: number) => void) {
	const { args, options, runtimeCwd, shared, sharedEnv } = attempt;
	const spawnEnv = { ...process.env, ...sharedEnv, ...getSubagentDepthEnv(options.maxSubagentDepth) };
	const spawnSpec = getPiSpawnCommand(args);
	const proc = spawn(spawnSpec.command, spawnSpec.args, {
		cwd: options.cwd ?? runtimeCwd,
		env: spawnEnv,
		stdio: ["ignore", "pipe", "pipe"],
		windowsHide: true,
	});
	const jsonlWriter = createJsonlWriter(shared.jsonlPath, proc.stdout);
	const flags: ChildRunFlags = {
		spawned: typeof proc.pid === "number" && proc.pid > 0,
		processClosed: false,
		settled: false,
		detached: false,
		intercomStarted: false,
		turnBudgetSoftReached: false,
		terminationUnconfirmedReported: false,
		childExited: false,
		forcedTerminationSignal: false,
		cleanTerminalAssistantStopReceived: false,
		agentSettledReceived: false,
		activeLongRunningNotified: false,
	};
	const run = {
		attempt,
		proc,
		jsonlWriter,
		resolve,
		mutatingFailures: createMutatingFailureState(),
		decodeChildEvent: createChildEventDecoder(),
		...flags,
	};
	proc.once("spawn", () => {
		run.spawned = true;
	});
	return run;
}

export function clearCancellationTimers(run: ChildRun): void {
	if (run.terminationCheckTimer) clearTimeout(run.terminationCheckTimer);
	run.terminationCheckTimer = undefined;
	if (run.cancellationHardKillTimer) clearTimeout(run.cancellationHardKillTimer);
	if (run.interruptTerminationTimer) clearTimeout(run.interruptTerminationTimer);
	run.cancellationHardKillTimer = undefined;
	run.interruptTerminationTimer = undefined;
}

export function recordProcessError(run: ChildRun, error: unknown): void {
	const { result, progress } = run.attempt;
	if (!result.error) result.error = error instanceof Error ? error.message : String(error);
	progress.error = result.error;
	if (!run.childExited && !run.processClosed && !run.settled && !run.detached) {
		progress.status = "running";
		fireUpdate(run);
	}
}

// A delivered signal is not an exit acknowledgement. Keep this attempt owned
// until close, including when the OS refuses every termination signal.
export function signalChild(run: ChildRun, signal: NodeJS.Signals): boolean {
	const { proc } = run;
	const { progress, startTime } = run.attempt;
	if (run.childExited || run.processClosed || run.settled || run.detached) return false;
	let sent = false;
	try {
		sent = proc.kill(signal);
	} catch (error) {
		recordProcessError(run, error);
	}
	if (!sent && !run.childExited && !run.processClosed && !run.settled && !run.detached) {
		recordProcessError(run, `Subagent ${signal} could not be delivered; child exit is not confirmed.`);
	}
	if (
		signal === "SIGKILL" &&
		!run.childExited &&
		!run.processClosed &&
		!run.settled &&
		!run.detached &&
		!run.terminationCheckTimer &&
		!run.terminationUnconfirmedReported
	) {
		run.terminationCheckTimer = setTimeout(() => {
			run.terminationCheckTimer = undefined;
			if (run.childExited || run.processClosed || run.settled || run.detached) return;
			run.terminationUnconfirmedReported = true;
			const message = `Subagent termination unconfirmed after SIGKILL${proc.pid ? ` (diagnostic PID ${proc.pid})` : ""}. This foreground call still owns the child and waits for its exit. Verify the child process before starting replacement work.`;
			progress.status = "running";
			progress.error = message;
			progress.activityState = "needs_attention";
			progress.durationMs = Date.now() - startTime;
			appendRecentOutput(progress, [message]);
			emitUpdateSnapshot(run, message);
		}, 2000);
		run.terminationCheckTimer.unref?.();
	}
	return sent;
}

export function scheduleCancellationHardKill(run: ChildRun, delayMs: number): void {
	if (run.cancellationHardKillTimer || run.childExited || run.processClosed || run.settled || run.detached) return;
	run.cancellationHardKillTimer = setTimeout(() => {
		run.cancellationHardKillTimer = undefined;
		if (!run.childExited && !run.processClosed && !run.settled && !run.detached) signalChild(run, "SIGKILL");
	}, delayMs);
	run.cancellationHardKillTimer.unref?.();
}

function clearTurnBudgetTimers(run: ChildRun): void {
	if (run.turnBudgetTerminationTimer) {
		clearTimeout(run.turnBudgetTerminationTimer);
		run.turnBudgetTerminationTimer = undefined;
	}
	if (run.turnBudgetHardKillTimer) {
		clearTimeout(run.turnBudgetHardKillTimer);
		run.turnBudgetHardKillTimer = undefined;
	}
}

export function clearTimeoutTimers(run: ChildRun): void {
	if (run.timeoutTimer) {
		clearTimeout(run.timeoutTimer);
		run.timeoutTimer = undefined;
	}
	if (run.timeoutTerminationTimer) {
		clearTimeout(run.timeoutTerminationTimer);
		run.timeoutTerminationTimer = undefined;
	}
	if (run.timeoutHardKillTimer) {
		clearTimeout(run.timeoutHardKillTimer);
		run.timeoutHardKillTimer = undefined;
	}
}

export function detachForIntercom(run: ChildRun): void {
	const { result, progress, startTime } = run.attempt;
	run.detached = true;
	run.processClosed = true;
	result.detached = true;
	result.detachedReason = "intercom coordination";
	progress.status = "detached";
	progress.durationMs = Date.now() - startTime;
	result.progressSummary = {
		toolCount: progress.toolCount,
		tokens: progress.tokens,
		durationMs: progress.durationMs,
	};
	finish(run, -2);
}

export function updateChildWatchdogState(run: ChildRun, snapshot: ChildWatchdogStateSnapshot): void {
	run.childWatchdogState = snapshot;
	run.attempt.result.watchdog = snapshot;
	run.attempt.progress.watchdog = snapshot;
}

export function clearWatchdogTailTimer(run: ChildRun): void {
	if (run.watchdogTailTimer) {
		clearTimeout(run.watchdogTailTimer);
		run.watchdogTailTimer = undefined;
	}
}

export function clearFinalDrainTimers(run: ChildRun): void {
	if (run.finalDrainTimer) {
		clearTimeout(run.finalDrainTimer);
		run.finalDrainTimer = undefined;
	}
	if (run.finalHardKillTimer) {
		clearTimeout(run.finalHardKillTimer);
		run.finalHardKillTimer = undefined;
	}
}

export function startFinalDrain(run: ChildRun): void {
	const { result } = run.attempt;
	if (childWatchdogIsActive(run.childWatchdogState)) {
		armWatchdogTail(run);
		return;
	}
	if (run.childExited || run.finalDrainTimer || run.settled || run.processClosed || run.detached) return;
	run.finalDrainTimer = setTimeout(() => {
		if (run.settled || run.processClosed || run.detached) return;
		const termSent = signalChild(run, "SIGTERM");
		run.forcedTerminationSignal = termSent || run.forcedTerminationSignal;
		if (!run.cleanTerminalAssistantStopReceived && !run.agentSettledReceived && !run.assistantError) {
			result.error =
				result.error ??
				`Subagent process did not exit within ${FINAL_STOP_GRACE_MS}ms after its terminal event. Forcing termination.`;
		}
		run.finalHardKillTimer = setTimeout(() => {
			if (run.settled || run.processClosed || run.detached) return;
			run.forcedTerminationSignal = signalChild(run, "SIGKILL") || run.forcedTerminationSignal;
		}, HARD_KILL_MS);
		run.finalHardKillTimer.unref?.();
	}, FINAL_STOP_GRACE_MS);
	run.finalDrainTimer.unref?.();
}

export function armWatchdogTail(run: ChildRun): void {
	if (
		(!run.cleanTerminalAssistantStopReceived && !run.agentSettledReceived) ||
		run.watchdogTailTimer ||
		run.settled ||
		run.processClosed ||
		run.detached
	)
		return;
	run.watchdogTailTimer = setTimeout(() => {
		run.watchdogTailTimer = undefined;
		updateChildWatchdogState(run, {
			phase: "stale",
			seq: (run.childWatchdogState?.seq ?? 0) + 1,
			lastUpdate: Date.now(),
			followUpPending: false,
			reason: "child watchdog tail timeout",
			timedOut: true,
		});
		startFinalDrain(run);
		fireUpdate(run);
	}, run.attempt.childWatchdog?.watchdogTailTimeoutMs ?? 120_000);
	run.watchdogTailTimer.unref?.();
}

export function applyChildLifecycle(run: ChildRun, action: ChildLifecycleAction): void {
	if (action === "cancel-drain") {
		clearFinalDrainTimers(run);
		clearWatchdogTailTimer(run);
		return;
	}
	if (action === "start-drain") startFinalDrain(run);
}

/** Settles the attempt with `code` once, after clearing every timer and listener the child set up. */
export function finish(run: ChildRun, code: number): void {
	if (run.settled) return;
	run.settled = true;
	clearCancellationTimers(run);
	clearFinalDrainTimers(run);
	clearWatchdogTailTimer(run);
	run.clearStdioGuard?.();
	clearTimeoutTimers(run);
	clearTurnBudgetTimers(run);
	if (run.protocolHardKillTimer) {
		clearTimeout(run.protocolHardKillTimer);
		run.protocolHardKillTimer = undefined;
	}
	if (run.activityTimer) {
		clearInterval(run.activityTimer);
		run.activityTimer = undefined;
	}
	run.unsubscribeIntercomDetach?.();
	run.removeAbortListener?.();
	run.removeInterruptListener?.();
	run.resolve(code);
}

export function emitUpdateSnapshot(run: ChildRun, text: string): void {
	const { options, progress, result } = run.attempt;
	if (!options.onUpdate || run.processClosed) return;
	const progressSnapshot = snapshotProgress(progress);
	const resultSnapshot = snapshotResult(result, progressSnapshot);
	const controlEvents = drainPendingControlEvents(run.attempt);
	options.onUpdate({
		content: [{ type: "text", text }],
		details: {
			mode: "single",
			results: [resultSnapshot],
			progress: [progressSnapshot],
			controlEvents,
		},
	});
}

export function fireUpdate(run: ChildRun): void {
	const { options, progress, result, startTime } = run.attempt;
	if (!options.onUpdate || run.processClosed) return;
	progress.durationMs = Date.now() - startTime;
	const output =
		(result.timedOut || result.turnBudgetExceeded) && result.finalOutput
			? result.finalOutput
			: getFinalOutput(result.messages);
	emitUpdateSnapshot(run, output || "(running...)");
}
