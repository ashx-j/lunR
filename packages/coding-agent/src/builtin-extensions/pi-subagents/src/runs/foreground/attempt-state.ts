// The state one foreground model attempt (`runSingleAttempt`) shares across its child process, event
// handling and finalization, plus the control-event queue and the snapshots its progress updates send.
import { parseSessionUsage } from "../../shared/session-tokens.ts";
import { splitKnownThinkingSuffix } from "../../shared/model-info.ts";
import { existsSync, unlinkSync } from "node:fs";
import type { Message } from "@earendil-works/pi-ai";
import type { ChildSpec } from "../../shared/types.ts";
import type { ChildTranscriptWriter } from "../../shared/child-transcript.ts";
import type {
	AgentProgress,
	ArtifactPaths,
	ControlEvent,
	RunSyncOptions,
	SingleResult,
	Usage,
} from "../../shared/types.ts";
import {
	DEFAULT_CONTROL_CONFIG,
	claimControlNotification,
	shouldNotifyControlEvent,
} from "../shared/subagent-control.ts";
import { resolveChildExcludeTools } from "../shared/child-tools.ts";
import { applyThinkingSuffix, buildPiArgs } from "../shared/pi-args.ts";
import type { SingleOutputSnapshot } from "../shared/single-output.ts";
import { appendTurnBudgetSystemPrompt, initialTurnBudgetState } from "../shared/turn-budget.ts";
import { initialToolBudgetState } from "../shared/tool-budget.ts";
import { resolveWatchdogConfig } from "../../watchdog/settings.ts";
import { resolveChildWatchdogConfig } from "../../watchdog/child-status.ts";

/** The output text written to the output artifact, keyed by the attempt's result. */
export const artifactOutputByResult = new WeakMap<SingleResult, string>();
/** The output text acceptance checks read, before the acceptance report is stripped. */
export const acceptanceOutputByResult = new WeakMap<SingleResult, string>();

export function emptyUsage(): Required<Usage> {
	return {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		cost: 0,
		turns: 0,
		unknownRequests: 0,
		partialRequests: 0,
		unknownCosts: 0,
	};
}

export function formatTimeoutMessage(timeoutMs: number): string {
	return `Subagent timed out after ${timeoutMs}ms.`;
}

function resolveAttemptTimeout(
	options: RunSyncOptions,
): { timeoutMs: number; remainingMs: number; message: string } | undefined {
	if (options.timeoutMs === undefined) return undefined;
	const deadlineAt = options.deadlineAt ?? Date.now() + options.timeoutMs;
	return {
		timeoutMs: options.timeoutMs,
		remainingMs: Math.max(0, deadlineAt - Date.now()),
		message: formatTimeoutMessage(options.timeoutMs),
	};
}

export function appendRecentOutput(progress: AgentProgress, lines: string[]): void {
	if (lines.length === 0) return;
	progress.recentOutput.push(...lines.filter((line) => line.trim()));
	if (progress.recentOutput.length > 50) {
		progress.recentOutput.splice(0, progress.recentOutput.length - 50);
	}
}

export function snapshotProgress(progress: AgentProgress): AgentProgress {
	return {
		...progress,
		skills: progress.skills ? [...progress.skills] : undefined,
		recentTools: progress.recentTools.map((tool) => ({ ...tool })),
		recentOutput: [...progress.recentOutput],
	};
}

export function snapshotResult(result: SingleResult, progress: AgentProgress): SingleResult {
	return {
		...result,
		messages:
			result.outputMode === "file-only" && result.savedOutputPath
				? undefined
				: result.messages
					? [...result.messages]
					: undefined,
		usage: { ...result.usage },
		skills: result.skills ? [...result.skills] : undefined,
		attemptedModels: result.attemptedModels ? [...result.attemptedModels] : undefined,
		modelAttempts: result.modelAttempts
			? result.modelAttempts.map((attempt) => ({
					...attempt,
					usage: attempt.usage ? { ...attempt.usage } : undefined,
				}))
			: undefined,
		controlEvents: result.controlEvents ? result.controlEvents.map((event) => ({ ...event })) : undefined,
		progress,
		progressSummary: result.progressSummary ? { ...result.progressSummary } : undefined,
		artifactPaths: result.artifactPaths ? { ...result.artifactPaths } : undefined,
		truncation: result.truncation ? { ...result.truncation } : undefined,
		outputReference: result.outputReference ? { ...result.outputReference } : undefined,
	};
}

/** What `runSync` resolves once and passes to every model attempt. */
export interface AttemptShared {
	sessionEnabled: boolean;
	systemPrompt: string;
	resolvedSkillNames?: string[];
	skillsWarning?: string;
	jsonlPath?: string;
	artifactPaths?: ArtifactPaths;
	transcriptWriter?: ChildTranscriptWriter;
	attemptNotes: string[];
	outputSnapshot?: SingleOutputSnapshot;
	originalTask?: string;
}

/** Fields an attempt reassigns while its child runs. Read them from the state object, never from a destructured copy. */
interface AttemptFlags {
	interruptedByControl: boolean;
	pendingControlEvents: ControlEvent[];
	observedMutationAttempt: boolean;
}

export type AttemptState = ReturnType<typeof createAttemptState>;

/** Builds the child's arguments, the attempt's result and progress, and clears a stale structured-output file. */
export function createAttemptState(
	runtimeCwd: string,
	spec: ChildSpec,
	task: string,
	model: string | undefined,
	options: RunSyncOptions,
	shared: AttemptShared,
) {
	const usageBeforeAttempt = parseSessionUsage(options.sessionFile ?? options.sessionDir);
	const effectiveThinking = options.thinkingOverride;
	const modelArg = applyThinkingSuffix(model, effectiveThinking, options.thinkingOverride !== undefined);
	const watchdogConfig = resolveWatchdogConfig(options.cwd ?? runtimeCwd);
	const childWatchdog = watchdogConfig.ok
		? resolveChildWatchdogConfig({
				config: watchdogConfig.config,
				agent: spec.childId,
				runId: options.runId,
				childIndex: options.index ?? 0,
			})
		: undefined;
	const excludeTools = resolveChildExcludeTools({
		permissions: spec.effectivePermissions,
		fanoutAuthorized: spec.fanoutAuthorized,
	});
	const appendPrompt = appendTurnBudgetSystemPrompt(shared.systemPrompt, options.turnBudget);
	const {
		args,
		env: sharedEnv,
		tempDir,
		toolDiagnosticPath,
	} = buildPiArgs({
		baseArgs: ["--mode", "json", "-p"],
		task,
		sessionEnabled: shared.sessionEnabled,
		sessionDir: options.sessionDir,
		sessionFile: options.sessionFile,
		model: modelArg,
		thinking: effectiveThinking,
		systemPromptMode: "append",
		inheritProjectContext: true,
		inheritSkills: false,
		requireReadTool: Boolean(shared.resolvedSkillNames?.length),
		excludeTools,
		communicationEnabled: options.communicationEnabled,
		childPermission: spec.effectivePermissions,
		childId: spec.childId,
		childDescription: spec.description,
		systemPrompt: appendPrompt || undefined,
		cwd: options.cwd ?? runtimeCwd,
		promptFileStem: spec.childId,
		intercomSessionName: options.intercomSessionName,
		orchestratorIntercomTarget: options.orchestratorIntercomTarget,
		runId: options.runId,
		childAgentName: spec.childId,
		childIndex: options.index ?? 0,
		parentEventSink: options.nestedRoute?.eventSink,
		parentControlInbox: options.nestedRoute?.controlInbox,
		parentRootRunId: options.nestedRoute?.rootRunId,
		parentCapabilityToken: options.nestedRoute?.capabilityToken,
		parentSessionId: options.parentSessionId,
		structuredOutput: options.structuredOutput,
		toolBudget: options.toolBudget,
		childWatchdog,
		waitToolEnabled: options.waitToolEnabled,
	});

	const thinkingFromModel = modelArg
		? splitKnownThinkingSuffix(modelArg).thinkingSuffix.slice(1) || undefined
		: undefined;
	// messages and usage start filled in here and are only replaced by full values.
	const result: SingleResult & { messages: Message[]; usage: Required<Usage> } = {
		childId: spec.childId,
		description: spec.description,
		permissions: spec.effectivePermissions,
		agent: spec.description,
		task: shared.originalTask ?? task,
		exitCode: 0,
		messages: [],
		usage: emptyUsage(),
		model: modelArg,
		thinking: thinkingFromModel,
		modelSelection: spec.modelSelection,
		artifactPaths: shared.artifactPaths,
		transcriptPath: shared.transcriptWriter ? shared.artifactPaths?.transcriptPath : undefined,
		skills: shared.resolvedSkillNames,
		skillsWarning: shared.skillsWarning,
		...(options.turnBudget ? { turnBudget: initialTurnBudgetState(options.turnBudget) } : {}),
		...(options.toolBudget ? { toolBudget: initialToolBudgetState(options.toolBudget) } : {}),
	};
	const startTime = Date.now();
	if (options.structuredOutput) {
		try {
			if (existsSync(options.structuredOutput.outputPath)) unlinkSync(options.structuredOutput.outputPath);
		} catch {
			// Missing/stale structured-output files are handled after the child exits.
		}
	}
	const controlConfig = options.controlConfig ?? DEFAULT_CONTROL_CONFIG;
	const allControlEvents: ControlEvent[] = [];
	const emittedControlEventKeys = new Set<string>();

	const progress: AgentProgress = {
		index: options.index ?? 0,
		childId: spec.childId,
		description: spec.description,
		permissions: spec.effectivePermissions,
		agent: spec.description,
		status: "running",
		task,
		skills: shared.resolvedSkillNames,
		model: modelArg,
		thinking: thinkingFromModel,
		modelSelection: spec.modelSelection,
		recentTools: [],
		recentOutput: [...shared.attemptNotes],
		toolCount: 0,
		tokens: 0,
		durationMs: 0,
		lastActivityAt: startTime,
	};
	result.progress = progress;
	const attemptTimeout = resolveAttemptTimeout(options);
	const flags: AttemptFlags = {
		interruptedByControl: false,
		pendingControlEvents: [],
		observedMutationAttempt: false,
	};
	return {
		runtimeCwd,
		spec,
		task,
		options,
		shared,
		usageBeforeAttempt,
		childWatchdog,
		args,
		sharedEnv,
		tempDir,
		toolDiagnosticPath,
		result,
		startTime,
		controlConfig,
		allControlEvents,
		emittedControlEventKeys,
		progress,
		attemptTimeout,
		...flags,
	};
}

/** Records a control event the config allows and has not sent yet, and queues it for the next progress update. */
export function emitControlEvent(attempt: AttemptState, event: ControlEvent): void {
	const { controlConfig, emittedControlEventKeys, allControlEvents, options } = attempt;
	if (!shouldNotifyControlEvent(controlConfig, event)) return;
	if (!claimControlNotification(controlConfig, event, emittedControlEventKeys)) return;
	allControlEvents.push(event);
	attempt.pendingControlEvents.push(event);
	options.onControlEvent?.(event);
}

export function drainPendingControlEvents(attempt: AttemptState): ControlEvent[] | undefined {
	if (attempt.pendingControlEvents.length === 0) return undefined;
	const events = attempt.pendingControlEvents;
	attempt.pendingControlEvents = [];
	return events;
}
