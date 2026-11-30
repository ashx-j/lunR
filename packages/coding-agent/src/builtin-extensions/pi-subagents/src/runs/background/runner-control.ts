// Run-level control of a background run: interrupt, stop and timeout of the run, its active children and its nested runs,
// and the signal, control inbox and timers that trigger them.

import {
	type NestedRunSummary,
	SUBAGENT_LIFECYCLE_ARTIFACT_VERSION,
	type TurnBudgetState,
} from "../../shared/types.ts";
import { projectNestedEvents, resolveNestedAsyncDir } from "../shared/nested-events.ts";
import {
	consumeInterruptRequest,
	deliverInterruptRequest,
	deliverStopRequest,
	deliverTimeoutRequest,
	watchAsyncControlInbox,
} from "./control-channel.ts";
import { updateRunnerActivityState } from "./runner-child-events.ts";
import { appendJsonl } from "./runner-event-log.ts";
import { type RunState, writeStatusPayload } from "./runner-state.ts";
import { consumeSteerAck, handleSteerCapability, handleSteerRequest } from "./runner-steering.ts";

const ASYNC_INTERRUPT_SIGNAL: NodeJS.Signals = process.platform === "win32" ? "SIGBREAK" : "SIGUSR2";

// A step registers its child's interrupt, timeout, stop and turn-budget abort handlers while it runs, and clears them with undefined.
export function registerStepInterrupt(run: RunState, flatIndex: number, interrupt: (() => void) | undefined): void {
	const { activeChildInterrupts } = run;
	if (!interrupt) {
		activeChildInterrupts.delete(flatIndex);
		return;
	}
	activeChildInterrupts.set(flatIndex, interrupt);
	if (run.interrupted) interrupt();
}

export function registerStepTimeout(run: RunState, flatIndex: number, interrupt: (() => void) | undefined): void {
	const { activeChildTimeouts } = run;
	if (!interrupt) {
		activeChildTimeouts.delete(flatIndex);
		return;
	}
	activeChildTimeouts.set(flatIndex, interrupt);
	if (run.timedOut) interrupt();
}

export function registerStepStop(run: RunState, flatIndex: number, stop: (() => void) | undefined): void {
	const { activeChildStops } = run;
	if (!stop) {
		activeChildStops.delete(flatIndex);
		return;
	}
	activeChildStops.set(flatIndex, stop);
	if (run.stopped) stop();
}

export function registerStepTurnBudgetAbort(
	run: RunState,
	flatIndex: number,
	abort: ((message: string, state?: TurnBudgetState) => void) | undefined,
): void {
	const { activeChildTurnBudgetAborts } = run;
	if (!abort) {
		activeChildTurnBudgetAborts.delete(flatIndex);
		return;
	}
	activeChildTurnBudgetAborts.set(flatIndex, abort);
}

function interruptActiveChildren(run: RunState): void {
	for (const interrupt of [...run.activeChildInterrupts.values()]) interrupt();
}

function timeoutActiveChildren(run: RunState): void {
	for (const interrupt of [...run.activeChildTimeouts.values()]) interrupt();
}

function stopActiveChildren(run: RunState): void {
	for (const stop of [...run.activeChildStops.values()]) stop();
}

function* nestedRuns(children: NestedRunSummary[] | undefined): Generator<NestedRunSummary> {
	for (const child of children ?? []) {
		yield child;
		yield* nestedRuns(child.children);
		yield* nestedRuns(child.steps?.flatMap((step) => step.children ?? []));
	}
}

function interruptNestedAsyncDescendants(run: RunState): void {
	const { config, eventsPath, id } = run;
	if (!config.nestedRoute) return;
	let registry: ReturnType<typeof projectNestedEvents>;
	try {
		registry = projectNestedEvents(config.nestedRoute);
	} catch (error) {
		appendJsonl(
			eventsPath,
			JSON.stringify({
				type: "subagent.nested.interrupt_failed",
				ts: Date.now(),
				runId: id,
				message: error instanceof Error ? error.message : String(error),
			}),
		);
		return;
	}
	for (const nestedRun of nestedRuns(registry.children)) {
		if (nestedRun.state !== "running" && nestedRun.state !== "queued") continue;
		const nestedAsyncDir = nestedRun.asyncDir ?? resolveNestedAsyncDir(config.nestedRoute.rootRunId, nestedRun);
		if (!nestedAsyncDir) continue;
		try {
			deliverInterruptRequest({ asyncDir: nestedAsyncDir, pid: nestedRun.pid, source: "ancestor-interrupt" });
		} catch (error) {
			appendJsonl(
				eventsPath,
				JSON.stringify({
					type: "subagent.nested.interrupt_failed",
					ts: Date.now(),
					runId: id,
					targetRunId: nestedRun.id,
					message: error instanceof Error ? error.message : String(error),
				}),
			);
		}
	}
}

function stopNestedAsyncDescendants(run: RunState): void {
	const { config, eventsPath, id } = run;
	if (!config.nestedRoute) return;
	let registry: ReturnType<typeof projectNestedEvents>;
	try {
		registry = projectNestedEvents(config.nestedRoute);
	} catch (error) {
		appendJsonl(
			eventsPath,
			JSON.stringify({
				type: "subagent.nested.stop_failed",
				ts: Date.now(),
				runId: id,
				message: error instanceof Error ? error.message : String(error),
			}),
		);
		return;
	}
	for (const nestedRun of nestedRuns(registry.children)) {
		if (nestedRun.state !== "running" && nestedRun.state !== "queued") continue;
		const nestedAsyncDir = nestedRun.asyncDir ?? resolveNestedAsyncDir(config.nestedRoute.rootRunId, nestedRun);
		if (!nestedAsyncDir) continue;
		try {
			deliverStopRequest({ asyncDir: nestedAsyncDir, pid: nestedRun.pid, source: "ancestor-stop" });
		} catch (error) {
			appendJsonl(
				eventsPath,
				JSON.stringify({
					type: "subagent.nested.stop_failed",
					ts: Date.now(),
					runId: id,
					targetRunId: nestedRun.id,
					message: error instanceof Error ? error.message : String(error),
				}),
			);
		}
	}
}

function timeoutNestedAsyncDescendants(run: RunState): void {
	const { config, eventsPath, id } = run;
	if (!config.nestedRoute) return;
	let registry: ReturnType<typeof projectNestedEvents>;
	try {
		registry = projectNestedEvents(config.nestedRoute);
	} catch (error) {
		appendJsonl(
			eventsPath,
			JSON.stringify({
				type: "subagent.nested.timeout_failed",
				ts: Date.now(),
				runId: id,
				message: error instanceof Error ? error.message : String(error),
			}),
		);
		return;
	}
	for (const nestedRun of nestedRuns(registry.children)) {
		if (nestedRun.state !== "running" && nestedRun.state !== "queued") continue;
		const nestedAsyncDir = nestedRun.asyncDir ?? resolveNestedAsyncDir(config.nestedRoute.rootRunId, nestedRun);
		if (!nestedAsyncDir) continue;
		try {
			deliverTimeoutRequest({ asyncDir: nestedAsyncDir, pid: nestedRun.pid, source: "ancestor-timeout" });
		} catch (error) {
			appendJsonl(
				eventsPath,
				JSON.stringify({
					type: "subagent.nested.timeout_failed",
					ts: Date.now(),
					runId: id,
					targetRunId: nestedRun.id,
					message: error instanceof Error ? error.message : String(error),
				}),
			);
		}
	}
}

/** Pauses a running run: marks running steps paused, then interrupts nested runs and active children. */
function interruptRunner(run: RunState): void {
	const { asyncDir, launchInterruptController, statusPayload, eventsPath, id } = run;
	consumeInterruptRequest(asyncDir);
	if (run.interrupted || statusPayload.state !== "running") return;
	run.interrupted = true;
	launchInterruptController.abort();
	const now = Date.now();
	statusPayload.state = "paused";
	run.currentActivityState = undefined;
	statusPayload.activityState = undefined;
	statusPayload.lastUpdate = now;
	for (const step of statusPayload.steps) {
		if (step.status === "running") {
			step.status = "paused";
			step.activityState = undefined;
			step.endedAt = now;
			step.durationMs = step.startedAt ? now - step.startedAt : undefined;
			step.lastActivityAt = now;
		}
	}
	writeStatusPayload(run);
	appendJsonl(
		eventsPath,
		JSON.stringify({
			type: "subagent.run.paused",
			ts: now,
			runId: id,
		}),
	);
	interruptNestedAsyncDescendants(run);
	interruptActiveChildren(run);
}

/** Stops a running run: marks running and pending steps stopped, then stops nested runs and active children. */
function stopRunner(run: RunState): void {
	const { statusPayload, stopMessage, eventsPath, id, stopAbortController } = run;
	if (run.stopped || run.timedOut || run.interrupted || statusPayload.state !== "running") return;
	run.stopped = true;
	const now = Date.now();
	statusPayload.state = "stopped";
	statusPayload.stopped = true;
	statusPayload.error = stopMessage;
	run.currentActivityState = undefined;
	statusPayload.activityState = undefined;
	statusPayload.lastUpdate = now;
	for (const step of statusPayload.steps) {
		if (step.status !== "running" && step.status !== "pending") continue;
		step.status = "stopped";
		step.error = stopMessage;
		step.exitCode = 1;
		step.stopped = true;
		step.activityState = undefined;
		step.endedAt = now;
		step.durationMs = step.startedAt ? now - step.startedAt : 0;
		step.lastActivityAt = now;
	}
	writeStatusPayload(run);
	appendJsonl(
		eventsPath,
		JSON.stringify({
			type: "subagent.run.stopped",
			ts: now,
			runId: id,
			message: stopMessage,
		}),
	);
	stopAbortController.abort();
	stopNestedAsyncDescendants(run);
	stopActiveChildren(run);
}

/** Fails a running run on its deadline: marks running and pending steps timed out, then times out nested runs and active children. */
function timeoutRunner(run: RunState): void {
	const { statusPayload, timeoutMessage, eventsPath, id, config, timeoutAbortController } = run;
	if (run.timedOut || run.stopped || run.interrupted || statusPayload.state !== "running") return;
	run.timedOut = true;
	const now = Date.now();
	const message = timeoutMessage ?? "Subagent timed out.";
	statusPayload.state = "failed";
	statusPayload.timedOut = true;
	statusPayload.error = message;
	run.currentActivityState = undefined;
	statusPayload.activityState = undefined;
	statusPayload.lastUpdate = now;
	for (const step of statusPayload.steps) {
		if (step.status !== "running" && step.status !== "pending") continue;
		step.status = "failed";
		step.error = message;
		step.exitCode = 1;
		step.timedOut = true;
		step.activityState = undefined;
		step.endedAt = now;
		step.durationMs = step.startedAt ? now - step.startedAt : 0;
		step.lastActivityAt = now;
	}
	writeStatusPayload(run);
	appendJsonl(
		eventsPath,
		JSON.stringify({
			type: "subagent.run.timed_out",
			ts: now,
			runId: id,
			timeoutMs: config.timeoutMs,
			deadlineAt: config.deadlineAt,
			message,
		}),
	);
	timeoutAbortController.abort();
	timeoutNestedAsyncDescendants(run);
	timeoutActiveChildren(run);
}

/**
 * Starts the activity timer, the interrupt signal handler, the control inbox and the deadline timer, then logs
 * `subagent.run.started`. Returns the function that closes the control inbox.
 */
export function startRunControl(run: RunState): () => void {
	const { controlConfig, statusPayload, asyncDir, config, eventsPath, overallStartTime, id, cwd } = run;
	if (controlConfig.enabled) {
		run.activityTimer = setInterval(() => {
			if (statusPayload.state !== "running") return;
			const now = Date.now();
			updateRunnerActivityState(run, now);
		}, 1000);
		run.activityTimer.unref?.();
	}

	process.on(ASYNC_INTERRUPT_SIGNAL, () => interruptRunner(run));
	// Portable control inbox: the parent drops control request files here when
	// it cannot deliver OS signals (e.g. ENOSYS on Windows) or when steering a
	// live child. Interrupts still route into the same graceful interruptRunner().
	const disposeControlInbox = watchAsyncControlInbox(asyncDir, {
		onInterrupt: () => interruptRunner(run),
		onTimeout: () => timeoutRunner(run),
		onStop: () => stopRunner(run),
		onSteer: (request) => handleSteerRequest(run, request),
		onSteerCapability: (capability) => handleSteerCapability(run, capability),
		onSteerAck: (ack) => consumeSteerAck(run, ack),
	});
	if (config.deadlineAt !== undefined) {
		const remainingMs = Math.max(0, config.deadlineAt - Date.now());
		run.timeoutTimer = setTimeout(() => timeoutRunner(run), remainingMs);
		run.timeoutTimer.unref?.();
	}
	appendJsonl(
		eventsPath,
		JSON.stringify({
			type: "subagent.run.started",
			lifecycleArtifactVersion: SUBAGENT_LIFECYCLE_ARTIFACT_VERSION,
			ts: overallStartTime,
			runId: id,
			mode: statusPayload.mode,
			cwd,
			pid: process.pid,
		}),
	);
	return disposeControlInbox;
}
