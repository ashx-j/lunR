// Turns a foreground child's stdout events and idle time into the attempt's messages, usage, progress,
// turn budget and control events.

import type { Message } from "@earendil-works/pi-ai";
import { splitKnownThinkingSuffix } from "../../shared/model-info.ts";
import type { AgentProgress, ControlEvent } from "../../shared/types.ts";
import { extractTextFromContent, extractToolArgsPreview } from "../../shared/utils.ts";
import {
	acceptChildWatchdogEvent,
	childWatchdogIsActive,
	isChildWatchdogStatusEvent,
} from "../../watchdog/child-status.ts";
import { projectChildLifecycle } from "../shared/child-protocol.ts";
import {
	didMutatingToolFail,
	isMutatingTool,
	nextLongRunningTrigger,
	recordMutatingFailure,
	resetMutatingFailureState,
	resolveCurrentPath,
	shouldEscalateMutatingFailures,
	summarizeRecentMutatingFailures,
} from "../shared/long-running-guard.ts";
import { buildControlEvent, deriveActivityState } from "../shared/subagent-control.ts";
import { toolBudgetState } from "../shared/tool-budget.ts";
import {
	shouldAbortForTurnBudget,
	turnBudgetExceededMessage,
	turnBudgetSoftNote,
	turnBudgetState,
} from "../shared/turn-budget.ts";
import {
	applyChildLifecycle,
	armWatchdogTail,
	type ChildRun,
	clearFinalDrainTimers,
	clearWatchdogTailTimer,
	fireUpdate,
	signalChild,
	startFinalDrain,
	updateChildWatchdogState,
} from "./attempt-child.ts";
import { appendRecentOutput, emitControlEvent } from "./attempt-state.ts";

const mutatingFailureWindowMs = 5 * 60_000;

function extractThinkingText(content: unknown): string | undefined {
	if (!Array.isArray(content)) return undefined;
	let latest = "";
	for (const part of content) {
		if (!part || typeof part !== "object") continue;
		if ("type" in part && part.type === "thinking" && "thinking" in part && typeof part.thinking === "string") {
			const text = part.thinking.trim();
			if (text) latest = part.thinking;
		}
	}
	return latest || undefined;
}

const currentToolDurationMs = (progress: AgentProgress, now: number) =>
	progress.currentToolStartedAt ? Math.max(0, now - progress.currentToolStartedAt) : undefined;

function emitNeedsAttention(
	run: ChildRun,
	now: number,
	input: {
		message?: string;
		reason?: ControlEvent["reason"];
		recentFailureSummary?: string;
		currentTool?: string;
		currentPath?: string;
		currentToolDurationMs?: number;
	} = {},
): boolean {
	const { controlConfig, progress, options, spec, result } = run.attempt;
	if (!controlConfig.enabled) return false;
	const previous = progress.activityState;
	progress.activityState = "needs_attention";
	const event = buildControlEvent({
		type: "needs_attention",
		from: previous,
		to: "needs_attention",
		runId: options.runId,
		agent: spec.description,
		index: options.index,
		ts: now,
		lastActivityAt: progress.lastActivityAt,
		message: input.message,
		reason: input.reason ?? "idle",
		turns: result.usage.turns,
		tokens: progress.tokens,
		toolCount: progress.toolCount,
		currentTool: input.currentTool ?? progress.currentTool,
		currentToolDurationMs: input.currentToolDurationMs ?? currentToolDurationMs(progress, now),
		currentPath: input.currentPath ?? progress.currentPath,
		recentFailureSummary: input.recentFailureSummary,
	});
	emitControlEvent(run.attempt, event);
	return previous !== "needs_attention";
}

function emitActiveLongRunning(run: ChildRun, now: number, reason: ControlEvent["reason"]): boolean {
	const { controlConfig, progress, options, spec, result, startTime } = run.attempt;
	if (!controlConfig.enabled || run.activeLongRunningNotified || progress.activityState === "needs_attention")
		return false;
	run.activeLongRunningNotified = true;
	const previous = progress.activityState;
	progress.activityState = "active_long_running";
	emitControlEvent(
		run.attempt,
		buildControlEvent({
			type: "active_long_running",
			from: previous,
			to: "active_long_running",
			runId: options.runId,
			agent: spec.description,
			index: options.index,
			ts: now,
			message: `${spec.description} is still active but long-running`,
			reason,
			turns: result.usage.turns,
			tokens: progress.tokens,
			toolCount: progress.toolCount,
			currentTool: progress.currentTool,
			currentToolDurationMs: currentToolDurationMs(progress, now),
			currentPath: progress.currentPath,
			elapsedMs: now - startTime,
		}),
	);
	return true;
}

function requestTurnBudgetAbort(run: ChildRun, turnCount: number): void {
	const { options, result, progress, startTime } = run.attempt;
	const budget = options.turnBudget;
	if (
		!budget ||
		result.timedOut ||
		result.turnBudgetExceeded ||
		run.attempt.interruptedByControl ||
		run.processClosed ||
		run.settled ||
		run.detached
	)
		return;
	const message = turnBudgetExceededMessage(budget, turnCount);
	result.turnBudgetExceeded = true;
	result.wrapUpRequested = true;
	result.turnBudget = turnBudgetState(budget, turnCount, true);
	result.error = message;
	result.finalOutput = message;
	progress.status = "failed";
	progress.error = message;
	progress.durationMs = Date.now() - startTime;
	fireUpdate(run);
	signalChild(run, "SIGINT");
	run.turnBudgetTerminationTimer = setTimeout(() => {
		if (run.processClosed || run.settled || run.detached || result.timedOut) return;
		signalChild(run, "SIGTERM");
	}, 1000);
	run.turnBudgetTerminationTimer.unref?.();
	run.turnBudgetHardKillTimer = setTimeout(() => {
		if (run.processClosed || run.settled || run.detached || result.timedOut) return;
		signalChild(run, "SIGKILL");
	}, 4000);
	run.turnBudgetHardKillTimer.unref?.();
}

function updateTurnBudget(run: ChildRun, turnCount: number, terminalAssistantStop: boolean): void {
	const { options, result, progress } = run.attempt;
	const budget = options.turnBudget;
	if (!budget || result.timedOut || result.turnBudgetExceeded) return;
	if (turnCount < budget.maxTurns) {
		result.turnBudget = { ...budget, outcome: "within-budget", turnCount };
		return;
	}
	if (!run.turnBudgetSoftReached) {
		run.turnBudgetSoftReached = true;
		result.wrapUpRequested = true;
		appendRecentOutput(progress, [turnBudgetSoftNote(budget, turnCount)]);
	}
	result.turnBudget = turnBudgetState(budget, turnCount, false);
	if (shouldAbortForTurnBudget(budget, turnCount, terminalAssistantStop)) {
		requestTurnBudgetAbort(run, turnCount);
	}
}

/** Moves the attempt to needs-attention or active-long-running when idle time or size says so; true when it changed. */
export function updateActivityState(run: ChildRun, now: number): boolean {
	const { controlConfig, progress, result, startTime } = run.attempt;
	if (!controlConfig.enabled) return false;
	const idleState = deriveActivityState({
		config: controlConfig,
		startedAt: startTime,
		lastActivityAt: progress.lastActivityAt,
		now,
	});
	if (idleState === "needs_attention") {
		return progress.activityState === "needs_attention" ? false : emitNeedsAttention(run, now);
	}
	const activeReason = nextLongRunningTrigger(controlConfig, {
		startedAt: startTime,
		now,
		turns: result.usage.turns,
		tokens: progress.tokens,
	});
	return activeReason ? emitActiveLongRunning(run, now, activeReason) : false;
}

/** Handles one stdout line of the child: writes it to the JSONL and transcript artifacts and applies its event. */
export function processLine(run: ChildRun, line: string): void {
	const { jsonlWriter } = run;
	const { shared, options, spec, result, progress, startTime, controlConfig, childWatchdog } = run.attempt;
	if (!line.trim()) return;
	let evt: { type?: string; message?: Message; toolName?: string; args?: unknown; willRetry?: unknown };
	let assembled: string | undefined;
	try {
		assembled = run.decodeChildEvent(line);
	} catch {
		jsonlWriter.writeLine(line);
		shared.transcriptWriter?.writeStdoutLine(line);
		return;
	}
	if (assembled === undefined) return;
	line = assembled;
	jsonlWriter.writeLine(line);
	try {
		evt = JSON.parse(line) as {
			type?: string;
			message?: Message;
			toolName?: string;
			args?: unknown;
			willRetry?: unknown;
		};
	} catch {
		shared.transcriptWriter?.writeStdoutLine(line);
		// Non-JSON stdout lines are expected; only structured events are parsed.
		return;
	}
	shared.transcriptWriter?.writeChildEvent(evt);
	if (evt.type === "agent_settled") run.agentSettledReceived = true;
	applyChildLifecycle(run, projectChildLifecycle(evt));

	if (isChildWatchdogStatusEvent(evt)) {
		if (!childWatchdog) return;
		const next = acceptChildWatchdogEvent({
			current: run.childWatchdogState,
			event: evt,
			runId: options.runId,
			// The child tags its events with the agent it was configured with (spec.childId, see resolveChildWatchdogConfig in createAttemptState).
			agent: spec.childId,
			childIndex: options.index ?? 0,
		});
		if (!next) return;
		updateChildWatchdogState(run, next);
		if (childWatchdogIsActive(next)) {
			clearFinalDrainTimers(run);
			armWatchdogTail(run);
		} else {
			clearWatchdogTailTimer(run);
			if (run.cleanTerminalAssistantStopReceived || run.agentSettledReceived) startFinalDrain(run);
		}
		fireUpdate(run);
		return;
	}

	const now = Date.now();
	progress.durationMs = now - startTime;
	progress.lastActivityAt = now;
	updateActivityState(run, now);

	if ((evt.type === "message_update" || evt.type === "message_start") && evt.message) {
		const thinkingText = extractThinkingText(evt.message.content);
		if (thinkingText) progress.thinkingText = thinkingText;
		// lunr: compact rows no longer show thinking. Skip per-token
		// invalidates on message_update so the running glyph is not rebuilt
		// on every stream delta.
		if (evt.type === "message_start") fireUpdate(run);
	}

	if (evt.type === "tool_execution_start") {
		const toolArgs =
			evt.args && typeof evt.args === "object" && !Array.isArray(evt.args)
				? (evt.args as Record<string, unknown>)
				: {};
		if (options.allowIntercomDetach && (evt.toolName === "intercom" || evt.toolName === "contact_supervisor")) {
			run.intercomStarted = true;
		}
		progress.toolCount++;
		if (options.toolBudget) {
			result.toolBudget = toolBudgetState(options.toolBudget, progress.toolCount);
		}
		progress.currentTool = evt.toolName;
		progress.currentToolArgs = extractToolArgsPreview(toolArgs);
		progress.currentToolStartedAt = now;
		progress.currentPath = resolveCurrentPath(evt.toolName, toolArgs);
		const mutates = isMutatingTool(evt.toolName, toolArgs);
		run.attempt.observedMutationAttempt = run.attempt.observedMutationAttempt || mutates;
		run.pendingToolResult = { tool: evt.toolName ?? "tool", path: progress.currentPath, mutates, startedAt: now };
		fireUpdate(run);
	}

	if (evt.type === "tool_execution_end") {
		if (progress.currentTool) {
			progress.recentTools.push({
				tool: progress.currentTool,
				args: progress.currentToolArgs || "",
				endMs: now,
			});
		}
		progress.currentTool = undefined;
		progress.currentToolArgs = undefined;
		progress.currentToolStartedAt = undefined;
		progress.currentPath = undefined;
		fireUpdate(run);
	}

	if (evt.type === "message_end" && evt.message) {
		result.messages.push(evt.message);
		if (evt.message.role === "assistant") {
			result.usage.turns++;
			progress.turnCount = result.usage.turns;
			const stopReason = (evt.message as { stopReason?: string }).stopReason;
			const hasToolCall =
				Array.isArray(evt.message.content) &&
				evt.message.content.some((part) => (part as { type?: string }).type === "toolCall");
			const terminalAssistantStop = stopReason === "stop" && !hasToolCall;
			updateTurnBudget(run, result.usage.turns, terminalAssistantStop);
			const u = evt.message.usage;
			if (u) {
				result.usage.input += u.input || 0;
				result.usage.output += u.output || 0;
				result.usage.cacheRead += u.cacheRead || 0;
				result.usage.cacheWrite += u.cacheWrite || 0;
				result.usage.cost += u.cost?.total || 0;
				result.usage.unknownRequests += Number(u.measurement === "unknown");
				result.usage.partialRequests += Number(u.measurement === "partial");
				result.usage.unknownCosts += Number(u.costSource === "unknown");
				progress.tokens =
					result.usage.input + result.usage.output + result.usage.cacheRead + result.usage.cacheWrite;
			}
			if (!result.model && evt.message.model) {
				result.model = evt.message.model;
				const parsed = splitKnownThinkingSuffix(evt.message.model);
				if (parsed.thinkingSuffix) result.thinking = parsed.thinkingSuffix.slice(1);
				progress.model = result.model;
				progress.thinking = result.thinking;
			}
			if (evt.message.errorMessage) run.assistantError = evt.message.errorMessage;
			const assistantText = extractTextFromContent(evt.message.content);
			appendRecentOutput(progress, assistantText.split("\n").slice(-10));
			// Final assistant message: start the exit drain window.
			if (terminalAssistantStop) {
				if (!evt.message.errorMessage && assistantText.trim()) run.assistantError = undefined;
				run.cleanTerminalAssistantStopReceived ||= !evt.message.errorMessage;
				applyChildLifecycle(run, projectChildLifecycle(evt, true));
			}
		}
		updateActivityState(run, now);
		fireUpdate(run);
	}

	if (evt.type === "tool_result_end" && evt.message) {
		result.messages.push(evt.message);
		const resultText = extractTextFromContent(evt.message.content);
		if (options.toolBudget && run.pendingToolResult && resultText.includes("Tool budget hard limit reached")) {
			result.toolBudgetBlocked = true;
			result.toolBudget = toolBudgetState(options.toolBudget, progress.toolCount, run.pendingToolResult.tool);
		}
		appendRecentOutput(progress, resultText.split("\n").slice(-10));
		const toolSnapshot = run.pendingToolResult;
		run.pendingToolResult = undefined;
		if (toolSnapshot?.mutates && didMutatingToolFail(resultText)) {
			recordMutatingFailure(
				run.mutatingFailures,
				{
					tool: toolSnapshot.tool,
					path: toolSnapshot.path,
					error:
						resultText
							.split("\n")
							.find((line) => line.trim())
							?.trim()
							.slice(0, 180) ?? "mutating tool failed",
					ts: now,
				},
				mutatingFailureWindowMs,
			);
			if (shouldEscalateMutatingFailures(run.mutatingFailures, controlConfig.failedToolAttemptsBeforeAttention)) {
				emitNeedsAttention(run, now, {
					message: `${spec.description} needs attention after repeated mutating tool failures`,
					reason: "tool_failures",
					currentTool: toolSnapshot.tool,
					currentPath: toolSnapshot.path,
					currentToolDurationMs: toolSnapshot.startedAt ? Math.max(0, now - toolSnapshot.startedAt) : undefined,
					recentFailureSummary: summarizeRecentMutatingFailures(run.mutatingFailures),
				});
			}
		} else if (toolSnapshot?.mutates) {
			resetMutatingFailureState(run.mutatingFailures);
		}
		fireUpdate(run);
	}
}
