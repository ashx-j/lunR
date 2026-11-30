// How a background run turns child events and idle time into step status: tools, turns, tokens, the turn budget and control events.
import * as fs from "node:fs";
import * as path from "node:path";
import type { TurnBudgetState } from "../../shared/types.ts";
import {
	buildControlEvent,
	deriveActivityState,
	claimControlNotification,
	formatControlIntercomMessage,
	formatControlNoticeMessage,
} from "../shared/subagent-control.ts";
import { extractTextFromContent, extractToolArgsPreview } from "../../shared/utils.ts";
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
import { stripAcceptanceReport } from "../shared/acceptance.ts";
import {
	shouldAbortForTurnBudget,
	turnBudgetExceededMessage,
	turnBudgetSoftNote,
	turnBudgetState,
} from "../shared/turn-budget.ts";
import { toolBudgetState } from "../shared/tool-budget.ts";
import { acceptChildWatchdogEvent, isChildWatchdogStatusEvent } from "../../watchdog/child-status.ts";
import { type ChildEvent, isTerminalAssistantStop } from "./child-stream.ts";
import { appendJsonl } from "./runner-event-log.ts";
import { appendRecentStepOutput } from "./runner-status.ts";
import { type RunState, writeStatusPayload } from "./runner-state.ts";

const mutatingFailureWindowMs = 5 * 60_000;

function stepOutputActivityAt(run: RunState, index: number): number {
	const { statusPayload, overallStartTime, asyncDir } = run;
	const step = statusPayload.steps[index];
	let lastActivityAt = step?.lastActivityAt ?? step?.startedAt ?? overallStartTime;
	const outputPath = path.join(asyncDir, `output-${index}.log`);
	try {
		lastActivityAt = Math.max(lastActivityAt, fs.statSync(outputPath).mtimeMs);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
			console.error(`Failed to inspect async output file '${outputPath}':`, error);
		}
	}
	return lastActivityAt;
}

/** Appends a control event to events.jsonl when the control config lets it notify. */
export function appendControlEvent(run: RunState, event: ReturnType<typeof buildControlEvent>): void {
	const { eventsPath, controlConfig, config, statusPayload, emittedControlEventKeys } = run;
	if (event.reason === "completion_guard") {
		appendJsonl(eventsPath, JSON.stringify({ type: "subagent.control", event, channels: [] }));
		return;
	}
	if (!controlConfig.enabled) return;
	const childIntercomTarget = config.childIntercomTargets?.[event.index ?? statusPayload.currentStep];
	const channels =
		event.type === "active_long_running"
			? controlConfig.notifyChannels.filter((channel) => channel !== "intercom")
			: controlConfig.notifyChannels;
	if (
		channels.length === 0 ||
		!claimControlNotification(controlConfig, event, emittedControlEventKeys, childIntercomTarget)
	)
		return;
	appendJsonl(
		eventsPath,
		JSON.stringify({
			type: "subagent.control",
			event,
			channels,
			childIntercomTarget,
			noticeText: formatControlNoticeMessage(event, childIntercomTarget),
			...(config.controlIntercomTarget && channels.includes("intercom")
				? {
						intercom: {
							to: config.controlIntercomTarget,
							message: formatControlIntercomMessage(event, childIntercomTarget),
						},
					}
				: {}),
		}),
	);
}

function syncTopLevelCurrentTool(run: RunState): void {
	const { statusPayload } = run;
	const activeStep = statusPayload.steps
		.filter(
			(step) => step.status === "running" && typeof step.currentTool === "string" && step.currentTool.length > 0,
		)
		.sort((left, right) => (right.currentToolStartedAt ?? 0) - (left.currentToolStartedAt ?? 0))[0];
	statusPayload.currentTool = activeStep?.currentTool;
	statusPayload.currentToolStartedAt = activeStep?.currentToolStartedAt;
	statusPayload.currentPath = activeStep?.currentPath;
}

function maybeEmitActiveLongRunning(run: RunState, flatIndex: number, now: number): boolean {
	const { controlConfig, activeLongRunningSteps, statusPayload, overallStartTime, id } = run;
	if (!controlConfig.enabled || activeLongRunningSteps.has(flatIndex)) return false;
	const step = statusPayload.steps[flatIndex];
	if (!step || step.status !== "running" || step.activityState === "needs_attention") return false;
	const reason = nextLongRunningTrigger(controlConfig, {
		startedAt: step.startedAt ?? overallStartTime,
		now,
		turns: step.turnCount ?? 0,
		tokens: step.tokens?.total ?? 0,
	});
	if (!reason) return false;
	activeLongRunningSteps.add(flatIndex);
	const previous = step.activityState;
	step.activityState = "active_long_running";
	statusPayload.activityState =
		statusPayload.activityState === "needs_attention" ? "needs_attention" : "active_long_running";
	const event = buildControlEvent({
		type: "active_long_running",
		from: previous,
		to: "active_long_running",
		runId: id,
		agent: step.agent,
		index: flatIndex,
		ts: now,
		message: `${step.agent} is still active but long-running`,
		reason,
		turns: step.turnCount,
		tokens: step.tokens?.total,
		toolCount: step.toolCount,
		currentTool: step.currentTool,
		currentToolDurationMs: step.currentToolStartedAt ? Math.max(0, now - step.currentToolStartedAt) : undefined,
		currentPath: step.currentPath,
		elapsedMs: now - (step.startedAt ?? overallStartTime),
	});
	appendControlEvent(run, event);
	return true;
}

export function updateStepModel(
	run: RunState,
	flatIndex: number,
	model: string | undefined,
	thinking: string | undefined,
	now = Date.now(),
): void {
	const { statusPayload } = run;
	const step = statusPayload.steps[flatIndex];
	if (!step) return;
	step.model = model;
	step.thinking = thinking;
	statusPayload.lastUpdate = now;
	writeStatusPayload(run);
}

function updateStepTurnBudget(
	run: RunState,
	flatIndex: number,
	turnCount: number,
	now: number,
	terminalAssistantStop: boolean,
): void {
	const { config, statusPayload, eventsPath, id, activeChildTurnBudgetAborts } = run;
	const budget = config.turnBudget;
	const step = statusPayload.steps[flatIndex];
	if (!budget || !step || run.timedOut || run.stopped || run.turnBudgetExceeded || step.turnBudgetExceeded) return;
	if (turnCount < budget.maxTurns) {
		const state: TurnBudgetState = { ...budget, outcome: "within-budget", turnCount };
		step.turnBudget = state;
		statusPayload.turnBudget = state;
		return;
	}
	const state = turnBudgetState(budget, turnCount, false);
	step.turnBudget = state;
	statusPayload.turnBudget = state;
	if (!step.wrapUpRequested) {
		step.wrapUpRequested = true;
		statusPayload.wrapUpRequested = true;
		appendRecentStepOutput(step, [turnBudgetSoftNote(budget, turnCount)]);
	}
	if (!shouldAbortForTurnBudget(budget, turnCount, terminalAssistantStop)) return;
	const exceededState = turnBudgetState(budget, turnCount, true);
	const message = turnBudgetExceededMessage(budget, turnCount);
	step.turnBudget = exceededState;
	step.turnBudgetExceeded = true;
	step.wrapUpRequested = true;
	step.error = message;
	run.turnBudgetExceeded = true;
	statusPayload.turnBudget = exceededState;
	statusPayload.turnBudgetExceeded = true;
	statusPayload.wrapUpRequested = true;
	statusPayload.error = message;
	statusPayload.lastUpdate = now;
	appendJsonl(
		eventsPath,
		JSON.stringify({
			type: "subagent.step.turn_budget_exceeded",
			ts: now,
			runId: id,
			stepIndex: flatIndex,
			agent: step.agent,
			turnCount,
			maxTurns: budget.maxTurns,
			graceTurns: budget.graceTurns,
			message,
		}),
	);
	activeChildTurnBudgetAborts.get(flatIndex)?.(message, exceededState);
}

/** Applies one child event (watchdog, tool, tool result, assistant turn) to its step and writes status.json. */
export function updateStepFromChildEvent(run: RunState, flatIndex: number, event: ChildEvent): void {
	const { statusPayload, id, flatSteps, pendingToolResults, mutatingFailureStates, controlConfig } = run;
	const step = statusPayload.steps[flatIndex];
	if (!step) return;
	const now = Date.now();
	statusPayload.currentStep = flatIndex;
	if (isChildWatchdogStatusEvent(event)) {
		const next = acceptChildWatchdogEvent({
			current: step.watchdog,
			event,
			runId: id,
			agent: step.agent,
			childIndex: flatIndex,
		});
		if (!next) return;
		step.watchdog = next;
		step.lastActivityAt = now;
		statusPayload.lastActivityAt = now;
		statusPayload.lastUpdate = now;
		writeStatusPayload(run);
		return;
	}
	if (event.type === "tool_execution_start" && event.toolName) {
		const mutates = isMutatingTool(event.toolName, event.args);
		const currentPath = resolveCurrentPath(event.toolName, event.args);
		step.toolCount = (step.toolCount ?? 0) + 1;
		const configuredToolBudget = flatSteps[flatIndex]?.toolBudget;
		if (configuredToolBudget) {
			step.toolBudget = toolBudgetState(configuredToolBudget, step.toolCount);
			statusPayload.toolBudget = step.toolBudget;
		}
		step.currentTool = event.toolName;
		step.currentToolArgs = extractToolArgsPreview(event.args ?? {});
		step.currentToolStartedAt = now;
		step.currentPath = currentPath;
		pendingToolResults[flatIndex] = { tool: event.toolName, path: currentPath, mutates, startedAt: now };
		statusPayload.toolCount = (statusPayload.toolCount ?? 0) + 1;
		syncTopLevelCurrentTool(run);
	} else if (event.type === "tool_execution_end") {
		if (step.currentTool) {
			step.recentTools ??= [];
			step.recentTools.push({ tool: step.currentTool, args: step.currentToolArgs || "", endMs: now });
		}
		step.currentTool = undefined;
		step.currentToolArgs = undefined;
		step.currentToolStartedAt = undefined;
		step.currentPath = undefined;
		syncTopLevelCurrentTool(run);
	} else if (event.type === "tool_result_end" && event.message) {
		const toolSnapshot = pendingToolResults[flatIndex];
		pendingToolResults[flatIndex] = undefined;
		const resultText = extractTextFromContent(event.message.content);
		if (toolSnapshot && resultText.includes("Tool budget hard limit reached")) {
			const configuredToolBudget = flatSteps[flatIndex]?.toolBudget;
			if (configuredToolBudget) {
				step.toolBudget = toolBudgetState(configuredToolBudget, step.toolCount ?? 0, toolSnapshot.tool);
				step.toolBudgetBlocked = true;
				statusPayload.toolBudget = step.toolBudget;
				statusPayload.toolBudgetBlocked = true;
			}
		}
		appendRecentStepOutput(step, resultText.split("\n").slice(-10));
		if (toolSnapshot?.mutates && didMutatingToolFail(resultText)) {
			const state = mutatingFailureStates[flatIndex]!;
			recordMutatingFailure(
				state,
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
			if (
				controlConfig.enabled &&
				shouldEscalateMutatingFailures(state, controlConfig.failedToolAttemptsBeforeAttention) &&
				step.activityState !== "needs_attention"
			) {
				const previous = step.activityState;
				step.activityState = "needs_attention";
				statusPayload.activityState = "needs_attention";
				appendControlEvent(
					run,
					buildControlEvent({
						type: "needs_attention",
						from: previous,
						to: "needs_attention",
						runId: id,
						agent: step.agent,
						index: flatIndex,
						ts: now,
						message: `${step.agent} needs attention after repeated mutating tool failures`,
						reason: "tool_failures",
						turns: step.turnCount,
						tokens: step.tokens?.total,
						toolCount: step.toolCount,
						currentTool: toolSnapshot.tool,
						currentToolDurationMs: toolSnapshot.startedAt ? Math.max(0, now - toolSnapshot.startedAt) : undefined,
						currentPath: toolSnapshot.path,
						recentFailureSummary: summarizeRecentMutatingFailures(state),
					}),
				);
			}
		} else if (toolSnapshot?.mutates) {
			resetMutatingFailureState(mutatingFailureStates[flatIndex]!);
		}
	} else if (event.type === "message_end" && event.message?.role === "assistant") {
		appendRecentStepOutput(
			step,
			stripAcceptanceReport(extractTextFromContent(event.message.content)).split("\n").slice(-10),
		);
		step.turnCount = (step.turnCount ?? 0) + 1;
		const usage = event.message.usage;
		if (usage) {
			const input = (usage.input ?? usage.inputTokens ?? 0) + (usage.cacheRead ?? 0) + (usage.cacheWrite ?? 0);
			const output = usage.output ?? usage.outputTokens ?? 0;
			const previousInput = step.tokens?.input ?? 0;
			const previousOutput = step.tokens?.output ?? 0;
			step.tokens = {
				input: previousInput + input,
				output: previousOutput + output,
				total: previousInput + previousOutput + input + output,
			};
			const totalInput = statusPayload.totalTokens?.input ?? 0;
			const totalOutput = statusPayload.totalTokens?.output ?? 0;
			statusPayload.totalTokens = {
				input: totalInput + input,
				output: totalOutput + output,
				total: totalInput + totalOutput + input + output,
			};
		}
		statusPayload.turnCount = Math.max(statusPayload.turnCount ?? 0, step.turnCount);
		updateStepTurnBudget(run, flatIndex, step.turnCount, now, isTerminalAssistantStop(event.message));
	}
	syncTopLevelCurrentTool(run);
	step.lastActivityAt = now;
	statusPayload.lastActivityAt = now;
	statusPayload.lastUpdate = now;
	maybeEmitActiveLongRunning(run, flatIndex, now);
	writeStatusPayload(run);
}

/** The activity timer's tick: marks idle steps as needing attention and long runs as long-running. */
export function updateRunnerActivityState(run: RunState, now: number): boolean {
	const { controlConfig, statusPayload, overallStartTime, id } = run;
	if (!controlConfig.enabled) return false;
	let changed = false;
	let runLastActivityAt = statusPayload.lastActivityAt ?? overallStartTime;
	for (let index = 0; index < statusPayload.steps.length; index++) {
		const step = statusPayload.steps[index]!;
		if (step.status !== "running") continue;
		const lastActivityAt = stepOutputActivityAt(run, index);
		runLastActivityAt = Math.max(runLastActivityAt, lastActivityAt);
		if (step.lastActivityAt !== lastActivityAt) {
			step.lastActivityAt = lastActivityAt;
			changed = true;
		}
		const idleState = deriveActivityState({
			config: controlConfig,
			startedAt: step.startedAt ?? overallStartTime,
			lastActivityAt,
			now,
		});
		if (idleState === "needs_attention") {
			const previous = step.activityState;
			step.activityState = "needs_attention";
			if (previous !== "needs_attention") {
				appendControlEvent(
					run,
					buildControlEvent({
						from: previous,
						to: "needs_attention",
						runId: id,
						agent: step.agent,
						index,
						ts: now,
						lastActivityAt,
					}),
				);
				changed = true;
			}
		} else if (maybeEmitActiveLongRunning(run, index, now)) {
			changed = true;
		}
	}
	if (statusPayload.lastActivityAt !== runLastActivityAt) {
		statusPayload.lastActivityAt = runLastActivityAt;
		changed = true;
	}
	const nextRunState = statusPayload.steps.some((step) => step.activityState === "needs_attention")
		? "needs_attention"
		: statusPayload.steps.some((step) => step.activityState === "active_long_running")
			? "active_long_running"
			: undefined;
	if (nextRunState !== run.currentActivityState) {
		run.currentActivityState = nextRunState;
		statusPayload.activityState = nextRunState;
		changed = true;
	}
	statusPayload.lastUpdate = now;
	if (changed) writeStatusPayload(run);
	return changed;
}
