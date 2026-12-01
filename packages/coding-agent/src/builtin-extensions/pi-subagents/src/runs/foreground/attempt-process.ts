// Runs the child process of one foreground model attempt to its exit: intercom detach, the activity and
// timeout timers, the stdout and stderr readers, the exit, close and error handlers, abort and interrupt.

import { attachPostExitStdioGuard } from "../../shared/post-exit-stdio-guard.ts";
import { parseSessionRequests, parseSessionUsage, sessionUsageDelta } from "../../shared/session-tokens.ts";
import { INTERCOM_DETACH_REQUEST_EVENT, INTERCOM_DETACH_RESPONSE_EVENT } from "../../shared/types.ts";
import {
	createBoundedByteTail,
	createBoundedLineReader,
	formatProtocolOutputLimit,
	MAX_CHILD_STDERR_BYTES,
	type ProtocolOutputLimit,
} from "../shared/child-protocol.ts";
import { cleanupTempDir } from "../shared/pi-args.ts";
import { readChildToolDiagnosticError } from "../shared/tool-availability.ts";
import {
	clearCancellationTimers,
	clearFinalDrainTimers,
	clearTimeoutTimers,
	createChildRun,
	detachForIntercom,
	finish,
	fireUpdate,
	recordProcessError,
	scheduleCancellationHardKill,
	signalChild,
} from "./attempt-child.ts";
import { processLine, updateActivityState } from "./attempt-child-events.ts";
import { recoverDetachedResult } from "./attempt-finalize.ts";
import type { AttemptState } from "./attempt-state.ts";

/** Spawns the attempt's child and resolves with its exit code, -2 when it detached for intercom. */
export function runChildProcess(attempt: AttemptState): Promise<number> {
	const {
		options,
		spec,
		result,
		progress,
		startTime,
		controlConfig,
		attemptTimeout,
		shared,
		tempDir,
		toolDiagnosticPath,
		usageBeforeAttempt,
	} = attempt;
	return new Promise<number>((resolve) => {
		const run = createChildRun(attempt, resolve);
		const { proc, jsonlWriter } = run;

		run.unsubscribeIntercomDetach = options.intercomEvents?.on?.(INTERCOM_DETACH_REQUEST_EVENT, (payload) => {
			if (!options.allowIntercomDetach || run.detached || run.processClosed) return;
			if (!payload || typeof payload !== "object") return;
			const event = payload as { requestId?: unknown; runId?: unknown; agent?: unknown; childIndex?: unknown };
			const requestId = event.requestId;
			if (typeof requestId !== "string" || requestId.length === 0) return;
			const hasRoute = event.runId !== undefined || event.agent !== undefined || event.childIndex !== undefined;
			if (hasRoute) {
				if (typeof event.runId === "string" && event.runId !== options.runId) return;
				if (typeof event.agent === "string" && event.agent !== spec.childId && event.agent !== spec.description)
					return;
				if (typeof event.childIndex === "number" && event.childIndex !== (options.index ?? 0)) return;
			} else if (!run.intercomStarted) return;
			options.intercomEvents?.emit(INTERCOM_DETACH_RESPONSE_EVENT, {
				requestId,
				accepted: true,
				runId: options.runId,
				agent: spec.childId,
				childIndex: options.index ?? 0,
			});
			detachForIntercom(run);
		});

		if (controlConfig.enabled) {
			run.activityTimer = setInterval(() => {
				if (run.processClosed || run.settled || run.detached) return;
				const now = Date.now();
				if (updateActivityState(run, now)) {
					progress.durationMs = now - startTime;
					fireUpdate(run);
				}
			}, 1000);
			run.activityTimer.unref?.();
		}

		if (attemptTimeout) {
			run.timeoutTimer = setTimeout(() => {
				if (run.processClosed || run.settled || run.detached || attempt.interruptedByControl) return;
				result.timedOut = true;
				result.error = attemptTimeout.message;
				result.finalOutput = attemptTimeout.message;
				progress.status = "failed";
				progress.error = attemptTimeout.message;
				progress.durationMs = Date.now() - startTime;
				fireUpdate(run);
				signalChild(run, "SIGINT");
				run.timeoutTerminationTimer = setTimeout(() => {
					if (run.processClosed || run.settled || run.detached) return;
					signalChild(run, "SIGTERM");
				}, 1000);
				run.timeoutTerminationTimer.unref?.();
				run.timeoutHardKillTimer = setTimeout(() => {
					if (run.processClosed || run.settled || run.detached) return;
					signalChild(run, "SIGKILL");
				}, 4000);
				run.timeoutHardKillTimer.unref?.();
			}, attemptTimeout.remainingMs);
			run.timeoutTimer.unref?.();
		}

		const stderrTail = createBoundedByteTail();
		const failProtocol = (limit: ProtocolOutputLimit): void => {
			if (result.protocolError) return;
			result.protocolError = limit;
			result.error = formatProtocolOutputLimit(limit);
			progress.status = "failed";
			progress.error = result.error;
			progress.durationMs = Date.now() - startTime;
			fireUpdate(run);
			if (!run.childExited) {
				signalChild(run, "SIGTERM");
				run.protocolHardKillTimer = setTimeout(() => {
					if (!run.childExited) signalChild(run, "SIGKILL");
				}, 3000);
				run.protocolHardKillTimer.unref?.();
			}
		};
		const stdoutReader = createBoundedLineReader({ onLine: (line) => processLine(run, line), onLimit: failProtocol });
		const stderrReader = createBoundedLineReader({
			stream: "stderr",
			maxPendingLineBytes: MAX_CHILD_STDERR_BYTES,
			onLine: (line) => shared.transcriptWriter?.writeStderrLine(line),
			onLimit: (limit) => shared.transcriptWriter?.writeStderrLine(formatProtocolOutputLimit(limit)),
		});

		const clearStdioGuard = attachPostExitStdioGuard(proc, { idleMs: 2000, hardMs: 8000 });
		run.clearStdioGuard = clearStdioGuard;
		proc.stdout.on("data", (chunk: Buffer) => stdoutReader.push(chunk));
		proc.stderr.on("data", (chunk: Buffer) => {
			stderrTail.push(chunk);
			stderrReader.push(chunk);
		});
		const confirmChildExit = () => {
			run.childExited = true;
			if (run.terminationUnconfirmedReported) {
				progress.error = result.error;
				progress.activityState = undefined;
			}
			clearCancellationTimers(run);
			clearFinalDrainTimers(run);
		};
		proc.on("exit", confirmChildExit);
		proc.on("close", (code, signal) => {
			confirmChildExit();
			clearFinalDrainTimers(run);
			clearStdioGuard();
			void jsonlWriter.close().catch(() => {
				// JSONL artifact flush is best effort.
			});
			const toolDiagnosticError = readChildToolDiagnosticError(toolDiagnosticPath);
			cleanupTempDir(tempDir);
			stdoutReader.end();
			stderrReader.end();
			const persistedUsage = parseSessionUsage(options.sessionFile ?? options.sessionDir ?? result.sessionFile);
			if (persistedUsage) {
				result.usageRequests = parseSessionRequests(
					options.sessionFile ?? options.sessionDir ?? result.sessionFile,
				);
				result.usage = options.sessionFile ? persistedUsage : sessionUsageDelta(persistedUsage, usageBeforeAttempt);
				progress.tokens =
					result.usage.input + result.usage.output + result.usage.cacheRead + result.usage.cacheWrite;
			}
			const stderr = stderrTail.text();
			let closeError = result.error ?? toolDiagnosticError ?? run.assistantError;
			const forcedDrainAfterFinalSuccess =
				run.forcedTerminationSignal &&
				(run.cleanTerminalAssistantStopReceived || run.agentSettledReceived) &&
				!closeError;
			if (code !== 0 && stderr.trim() && !closeError && !forcedDrainAfterFinalSuccess) {
				closeError = stderr.trim();
			}
			const finalCode = forcedDrainAfterFinalSuccess
				? 0
				: run.forcedTerminationSignal || signal
					? (code ?? 1)
					: (code ?? 0);
			if (run.detached) {
				recoverDetachedResult(attempt, finalCode, closeError);
				finish(run, -2);
				return;
			}
			if (!result.error && closeError) result.error = closeError;
			run.processClosed = true;
			finish(run, finalCode);
		});
		proc.on("error", (error) => {
			// kill/send errors after spawn do not prove exit and must not discard escalation.
			if (run.spawned) {
				recordProcessError(run, error);
				return;
			}
			clearFinalDrainTimers(run);
			clearStdioGuard();
			void jsonlWriter.close().catch(() => {
				// JSONL artifact flush is best effort.
			});
			cleanupTempDir(tempDir);
			stdoutReader.end();
			stderrReader.end();
			if (!result.error) {
				result.error = error instanceof Error ? error.message : String(error);
			}
			finish(run, 1);
		});

		if (options.signal) {
			const kill = () => {
				if (run.childExited || run.processClosed || run.settled || run.detached) return;
				signalChild(run, "SIGTERM");
				scheduleCancellationHardKill(run, 3000);
			};
			if (options.signal.aborted) kill();
			else {
				options.signal.addEventListener("abort", kill, { once: true });
				run.removeAbortListener = () => options.signal?.removeEventListener("abort", kill);
			}
		}

		if (options.interruptSignal) {
			const interrupt = () => {
				if (run.processClosed || run.detached || run.settled) return;
				if (result.timedOut) return;
				attempt.interruptedByControl = true;
				clearTimeoutTimers(run);
				progress.status = "running";
				progress.durationMs = Date.now() - startTime;
				result.interrupted = true;
				result.finalOutput = "Interrupted. Waiting for explicit next action.";
				progress.activityState = undefined;
				fireUpdate(run);
				signalChild(run, "SIGINT");
				run.interruptTerminationTimer = setTimeout(() => {
					if (run.childExited || run.settled || run.processClosed || run.detached) return;
					signalChild(run, "SIGTERM");
				}, 1000);
				run.interruptTerminationTimer.unref?.();
				scheduleCancellationHardKill(run, 4000);
			};
			if (options.interruptSignal.aborted) interrupt();
			else {
				options.interruptSignal.addEventListener("abort", interrupt, { once: true });
				run.removeInterruptListener = () => options.interruptSignal?.removeEventListener("abort", interrupt);
			}
		}
	});
}
