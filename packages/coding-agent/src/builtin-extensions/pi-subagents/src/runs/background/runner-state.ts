// The async runner's config and the state one background run shares across its setup, step loop and finalization,
// plus the helpers that write that state to status.json.
import * as fs from "node:fs";
import * as path from "node:path";
import { resolveSubagentIntercomTarget } from "../../intercom/intercom-bridge.ts";
import { writeAtomicJson } from "../../shared/atomic-json.ts";
import {
	type AcceptanceLedger,
	type ActivityState,
	type ArtifactConfig,
	type ChainOutputMap,
	type MaxOutputConfig,
	type NestedRouteInfo,
	type ResolvedControlConfig,
	type ResolvedToolBudget,
	type ResolvedTurnBudget,
	SUBAGENT_LIFECYCLE_ARTIFACT_VERSION,
	type SubagentRunMode,
	type TokenUsage,
	type TurnBudgetState,
	type WorkflowGraphSnapshot,
} from "../../shared/types.ts";
import { createMutatingFailureState } from "../shared/long-running-guard.ts";
import { nestedSummaryFromAsyncStatus, writeNestedEvent } from "../shared/nested-events.ts";
import {
	DEFAULT_GLOBAL_CONCURRENCY_LIMIT,
	flattenSteps,
	isDynamicRunnerGroup,
	isParallelGroup,
	type BuiltRunnerStep as RunnerStep,
	Semaphore,
	type BuiltRunnerSubagentStep as SubagentStep,
} from "../shared/parallel-utils.ts";
import type { SessionLeaseRequest } from "../shared/session-lease.ts";
import { DEFAULT_CONTROL_CONFIG } from "../shared/subagent-control.ts";
import { initialToolBudgetState } from "../shared/tool-budget.ts";
import { initialTurnBudgetState } from "../shared/turn-budget.ts";
import {
	appendRunnerStepsToStatus,
	consumeChainAppendRequests,
	countPendingChainAppendRequests,
} from "./chain-append.ts";
import type { SteerCapability, SteerRequest } from "./control-channel.ts";
import { appendJsonl } from "./runner-event-log.ts";
import { combinedAbortSignal, type runSingleStep } from "./runner-single-step.ts";
import {
	type RunnerStatusPayload,
	type RunnerStatusStep,
	resolveAsyncStepTranscriptPath,
	type StepResult,
} from "./runner-status.ts";
import { createSteeringStatus } from "./steering.ts";

export interface SubagentRunConfig {
	id: string;
	steps: RunnerStep[];
	resultPath: string;
	cwd: string;
	/** The parent session's directory, which decides the project `.lunr/settings.json` output may not write. */
	sessionCwd?: string;
	placeholder: string;
	taskIndex?: number;
	totalTasks?: number;
	maxOutput?: MaxOutputConfig;
	artifactsDir?: string;
	artifactConfig?: Partial<ArtifactConfig>;
	sessionDir?: string;
	asyncDir: string;
	sessionId?: string | null;
	piPackageRoot?: string;
	piArgv1?: string;
	worktreeSetupHook?: string;
	worktreeSetupHookTimeoutMs?: number;
	worktreeBaseDir?: string;
	controlConfig?: ResolvedControlConfig;
	controlIntercomTarget?: string;
	childIntercomTargets?: Array<string | undefined>;
	resultMode?: SubagentRunMode;
	dynamicFanoutMaxItems?: number;
	workflowGraph?: WorkflowGraphSnapshot;
	nestedRoute?: NestedRouteInfo;
	nestedSelf?: {
		parentRunId: string;
		parentStepIndex?: number;
		depth: number;
		path?: Array<{ runId: string; stepIndex?: number; agent?: string }>;
	};
	timeoutMs?: number;
	deadlineAt?: number;
	turnBudget?: ResolvedTurnBudget;
	toolBudget?: ResolvedToolBudget;
	revivalLease?: SessionLeaseRequest;
	/** Global cap on simultaneously-running subagent tasks within this run. */
	globalConcurrencyLimit?: number;
}

export type SingleStepResult = Awaited<ReturnType<typeof runSingleStep>>;
/** A parallel task's result: a step result, or a task fail-fast skipped. */
export type ParallelTaskResult = SingleStepResult & { skipped?: boolean };

/** The fields of a run's state that change while it executes. */
interface RunProgress {
	previousOutput: string;
	interrupted: boolean;
	timedOut: boolean;
	stopped: boolean;
	turnBudgetExceeded: boolean;
	currentActivityState?: ActivityState;
	activityTimer?: NodeJS.Timeout;
	timeoutTimer?: NodeJS.Timeout;
	previousCumulativeTokens: TokenUsage;
	latestSessionFile?: string;
	flatIndex: number;
	stepCursor: number;
}

/** The state of one background run. Read the `RunProgress` fields from `run`, never from a destructured copy. */
export type RunState = ReturnType<typeof createRunState>;

/** Builds a run's state from its config and writes the first status.json. */
export function createRunState(
	config: SubagentRunConfig,
	onWriterProcess?: (writer: { state: "none" | "spawning" } | { state: "running"; pid: number }) => void,
) {
	const { id, steps, cwd, placeholder, artifactsDir, artifactConfig } = config;
	const globalSemaphore = new Semaphore(config.globalConcurrencyLimit ?? DEFAULT_GLOBAL_CONCURRENCY_LIMIT);
	const outputs: ChainOutputMap = {};
	const results: StepResult[] = [];
	const overallStartTime = Date.now();
	const asyncDir = config.asyncDir;
	const statusPath = path.join(asyncDir, "status.json");
	const eventsPath = path.join(asyncDir, "events.jsonl");
	const logPath = path.join(asyncDir, `subagent-log-${id}.md`);
	const controlConfig = config.controlConfig ?? DEFAULT_CONTROL_CONFIG;
	const activeChildInterrupts = new Map<number, () => void>();
	const activeChildTimeouts = new Map<number, () => void>();
	const activeChildStops = new Map<number, () => void>();
	const activeChildTurnBudgetAborts = new Map<number, (message: string, state?: TurnBudgetState) => void>();
	const pendingStepSteers: SteerRequest[] = [];
	const steeringCapabilities = new Map<number, SteerCapability>();
	const timeoutMessage =
		config.timeoutMs !== undefined ? `Subagent timed out after ${config.timeoutMs}ms.` : undefined;
	const stopMessage = "Subagent stopped by user.";
	const timeoutAbortController = new AbortController();
	const stopAbortController = new AbortController();
	const launchInterruptController = new AbortController();

	const flatSteps = flattenSteps(steps);
	const initialFlatStepCount = flatSteps.length;
	const parallelGroups: Array<{ start: number; count: number; stepIndex: number }> = [];
	const initialStatusSteps: RunnerStatusStep[] = [];
	let flatStepCount = 0;
	for (let stepIndex = 0; stepIndex < steps.length; stepIndex++) {
		const step = steps[stepIndex]!;
		if (isParallelGroup(step)) {
			parallelGroups.push({ start: flatStepCount, count: step.parallel.length, stepIndex });
			for (const task of step.parallel) {
				const taskFlatIndex = flatStepCount;
				const transcriptPath = resolveAsyncStepTranscriptPath({
					artifactsDir,
					artifactConfig,
					runId: id,
					agent: task.agent,
					flatIndex: taskFlatIndex,
					flatStepCount: initialFlatStepCount,
				});
				initialStatusSteps.push({
					childId: task.childId,
					description: task.description,
					permissions: task.permissions,
					agent: task.agent,
					phase: task.phase,
					label: task.label,
					outputName: task.outputName,
					structured: task.structured,
					status: "pending",
					...(task.toolBudget ? { toolBudget: initialToolBudgetState(task.toolBudget) } : {}),
					...(task.sessionFile ? { sessionFile: task.sessionFile } : {}),
					...(transcriptPath ? { transcriptPath } : {}),
					skills: task.skills,
					model: task.model,
					thinking: task.thinking,
					...(task.modelSelection ? { modelSelection: task.modelSelection } : {}),
					attemptedModels:
						task.modelCandidates && task.modelCandidates.length > 0
							? task.modelCandidates
							: task.model
								? [task.model]
								: undefined,
					recentTools: [],
					recentOutput: [],
				});
				flatStepCount++;
			}
		} else if (isDynamicRunnerGroup(step)) {
			parallelGroups.push({ start: flatStepCount, count: 1, stepIndex });
			initialStatusSteps.push({
				agent: `expand:${step.parallel.agent}`,
				phase: step.phase ?? step.parallel.phase,
				label: step.label ?? step.parallel.label ?? `Dynamic fanout (${step.collect.as})`,
				outputName: step.collect.as,
				structured: Boolean(step.collect.outputSchema),
				status: "pending",
				...(step.parallel.toolBudget ? { toolBudget: initialToolBudgetState(step.parallel.toolBudget) } : {}),
				recentTools: [],
				recentOutput: [],
			});
			flatStepCount++;
		} else {
			const stepFlatIndex = flatStepCount;
			const transcriptPath = resolveAsyncStepTranscriptPath({
				artifactsDir,
				artifactConfig,
				runId: id,
				agent: step.agent,
				flatIndex: stepFlatIndex,
				flatStepCount: initialFlatStepCount,
			});
			initialStatusSteps.push({
				childId: step.childId,
				description: step.description,
				permissions: step.permissions,
				agent: step.agent,
				phase: step.phase,
				label: step.label,
				outputName: step.outputName,
				structured: step.structured,
				status: "pending",
				...(step.toolBudget ? { toolBudget: initialToolBudgetState(step.toolBudget) } : {}),
				...(step.sessionFile ? { sessionFile: step.sessionFile } : {}),
				...(transcriptPath ? { transcriptPath } : {}),
				skills: step.skills,
				model: step.model,
				thinking: step.thinking,
				...(step.modelSelection ? { modelSelection: step.modelSelection } : {}),
				attemptedModels:
					step.modelCandidates && step.modelCandidates.length > 0
						? step.modelCandidates
						: step.model
							? [step.model]
							: undefined,
				recentTools: [],
				recentOutput: [],
			});
			flatStepCount++;
		}
	}
	const sessionEnabled = Boolean(config.sessionDir) || flatSteps.some((step) => Boolean(step.sessionFile));
	const statusPayload: RunnerStatusPayload = {
		lifecycleArtifactVersion: SUBAGENT_LIFECYCLE_ARTIFACT_VERSION,
		runId: id,
		...(config.sessionId ? { sessionId: config.sessionId } : {}),
		mode: config.resultMode ?? (flatSteps.length > 1 ? "chain" : "single"),
		...(config.nestedRoute ? { isNested: true } : {}),
		state: "running",
		steering: createSteeringStatus(),
		lastActivityAt: overallStartTime,
		startedAt: overallStartTime,
		lastUpdate: overallStartTime,
		...(config.timeoutMs !== undefined ? { timeoutMs: config.timeoutMs } : {}),
		...(config.deadlineAt !== undefined ? { deadlineAt: config.deadlineAt } : {}),
		...(config.turnBudget ? { turnBudget: initialTurnBudgetState(config.turnBudget) } : {}),
		...(config.toolBudget ? { toolBudget: initialToolBudgetState(config.toolBudget) } : {}),
		pid: process.pid,
		cwd,
		currentStep: 0,
		chainStepCount: steps.length,
		parallelGroups,
		workflowGraph: config.workflowGraph,
		steps: initialStatusSteps,
		artifactsDir,
		sessionDir: config.sessionDir,
		outputFile: path.join(asyncDir, "output-0.log"),
	};

	fs.mkdirSync(asyncDir, { recursive: true });
	writeAtomicJson(statusPath, statusPayload);
	const emittedControlEventKeys = new Set<string>();
	const activeLongRunningSteps = new Set<number>();
	const mutatingFailureStates = initialStatusSteps.map(() => createMutatingFailureState());
	const pendingToolResults: Array<{ tool: string; path?: string; mutates: boolean; startedAt?: number } | undefined> =
		initialStatusSteps.map(() => undefined);

	const progress: RunProgress = {
		previousOutput: "",
		interrupted: false,
		timedOut: false,
		stopped: false,
		turnBudgetExceeded: false,
		previousCumulativeTokens: { input: 0, output: 0, total: 0 },
		flatIndex: 0,
		stepCursor: 0,
	};
	const run = {
		config,
		onWriterProcess,
		id,
		steps,
		cwd,
		placeholder,
		artifactsDir,
		artifactConfig,
		globalSemaphore,
		outputs,
		results,
		overallStartTime,
		asyncDir,
		statusPath,
		eventsPath,
		logPath,
		controlConfig,
		activeChildInterrupts,
		activeChildTimeouts,
		activeChildStops,
		activeChildTurnBudgetAborts,
		pendingStepSteers,
		steeringCapabilities,
		timeoutMessage,
		stopMessage,
		timeoutAbortController,
		stopAbortController,
		launchInterruptController,
		flatSteps,
		sessionEnabled,
		statusPayload,
		emittedControlEventKeys,
		activeLongRunningSteps,
		mutatingFailureStates,
		pendingToolResults,
		launchCancellation: {
			signal: combinedAbortSignal([
				timeoutAbortController.signal,
				stopAbortController.signal,
				launchInterruptController.signal,
			]),
			onAbort: (task: SubagentStep): SingleStepResult =>
				run.stopped
					? stoppedStepResult(run, task.agent)
					: run.timedOut
						? timedOutStepResult(run, task.agent)
						: pausedStepResult(task.agent),
		},
		...progress,
	};
	return run;
}

function emitNestedSelfEvent(run: RunState, type: "subagent.nested.updated" | "subagent.nested.completed"): void {
	const { config, statusPayload, asyncDir, id } = run;
	if (!config.nestedRoute || !config.nestedSelf) return;
	try {
		writeNestedEvent(config.nestedRoute, {
			type,
			ts: Date.now(),
			parentRunId: config.nestedSelf.parentRunId,
			parentStepIndex: config.nestedSelf.parentStepIndex,
			child: nestedSummaryFromAsyncStatus(statusPayload, asyncDir, {
				id,
				parentRunId: config.nestedSelf.parentRunId,
				parentStepIndex: config.nestedSelf.parentStepIndex,
				depth: config.nestedSelf.depth,
				path: config.nestedSelf.path,
				mode: statusPayload.mode,
				ts: Date.now(),
			}),
		});
	} catch (error) {
		console.error("Failed to emit nested async status event:", error);
	}
}

function refreshWorkflowGraph(run: RunState): void {
	const { config, statusPayload } = run;
	if (!config.workflowGraph) return;
	const graph = structuredClone(statusPayload.workflowGraph ?? config.workflowGraph);
	const normalize = (
		status: RunnerStatusStep["status"],
	): "pending" | "running" | "completed" | "failed" | "paused" | "stopped" | "detached" => {
		if (status === "complete" || status === "completed") return "completed";
		if (
			status === "running" ||
			status === "failed" ||
			status === "paused" ||
			status === "stopped" ||
			status === "pending"
		)
			return status;
		return "pending";
	};
	const updateNode = (node: NonNullable<typeof graph.nodes>[number]): void => {
		if (node.flatIndex !== undefined) {
			const step = statusPayload.steps[node.flatIndex];
			if (step) {
				node.status = normalize(step.status);
				node.error = step.error;
				node.acceptanceStatus = step.acceptance?.status;
			}
			if (statusPayload.currentStep === node.flatIndex) graph.currentNodeId = node.id;
		}
		for (const child of node.children ?? []) updateNode(child);
		if (node.children?.length) {
			if (node.children.every((child) => child.status === "completed")) node.status = "completed";
			else if (node.children.some((child) => child.status === "running")) node.status = "running";
			else if (node.children.some((child) => child.status === "stopped")) node.status = "stopped";
			else if (node.children.some((child) => child.status === "failed")) node.status = "failed";
			else if (node.children.some((child) => child.status === "paused")) node.status = "paused";
		}
		if (node.error && node.status !== "stopped") node.status = "failed";
	};
	for (const node of graph.nodes) updateNode(node);
	statusPayload.workflowGraph = graph;
}

/** Writes status.json and tells a nested parent about the change. */
export function writeStatusPayload(run: RunState): void {
	const { statusPath, statusPayload } = run;
	refreshWorkflowGraph(run);
	writeAtomicJson(statusPath, statusPayload);
	emitNestedSelfEvent(
		run,
		statusPayload.state === "running" || statusPayload.state === "queued"
			? "subagent.nested.updated"
			: "subagent.nested.completed",
	);
}

export function pausedStepResult(agent: string): SingleStepResult {
	return {
		agent,
		output: "Paused after interrupt. Waiting for explicit next action.",
		exitCode: 0,
		interrupted: true,
	};
}

export function timedOutStepResult(run: RunState, agent: string): SingleStepResult {
	const { timeoutMessage } = run;
	return {
		agent,
		output: timeoutMessage ?? "Subagent timed out.",
		error: timeoutMessage ?? "Subagent timed out.",
		exitCode: 1,
		timedOut: true,
	};
}

export function stoppedStepResult(run: RunState, agent: string): SingleStepResult {
	const { stopMessage } = run;
	return {
		agent,
		output: stopMessage,
		error: stopMessage,
		exitCode: 1,
		stopped: true,
	};
}

/** Adds the steps of queued append requests to a running chain, or refreshes the pending count. */
export function consumePendingAppendRequests(run: RunState): void {
	const { statusPayload, asyncDir, steps, mutatingFailureStates, pendingToolResults, config, id, eventsPath } = run;
	if (statusPayload.mode !== "chain" || statusPayload.state !== "running") return;
	const requests = consumeChainAppendRequests(asyncDir);
	if (requests.length === 0) {
		const pendingAppends = countPendingChainAppendRequests(asyncDir);
		if ((statusPayload.pendingAppends ?? 0) !== pendingAppends) {
			statusPayload.pendingAppends = pendingAppends;
			statusPayload.lastUpdate = Date.now();
			writeStatusPayload(run);
		}
		return;
	}
	// The parent builds append requests with the async step builder, which sets agent on every child.
	const appendedSteps = requests.flatMap((request) => request.steps as RunnerStep[]);
	steps.push(...appendedSteps);
	const now = Date.now();
	const pendingAppends = countPendingChainAppendRequests(asyncDir);
	const added = appendRunnerStepsToStatus({
		status: statusPayload,
		steps: appendedSteps,
		now,
		pendingAppends,
	});
	mutatingFailureStates.push(...Array.from({ length: added.addedFlatSteps }, () => createMutatingFailureState()));
	pendingToolResults.push(...Array.from({ length: added.addedFlatSteps }, () => undefined));
	if (config.childIntercomTargets) {
		config.childIntercomTargets = statusPayload.steps.map((statusStep, index) =>
			resolveSubagentIntercomTarget(id, statusStep.childId ?? statusStep.agent, index),
		);
	}
	writeStatusPayload(run);
	for (const request of requests) {
		appendJsonl(
			eventsPath,
			JSON.stringify({
				type: "subagent.chain.append.accepted",
				ts: now,
				runId: id,
				requestId: request.id,
				stepCount: request.steps.length,
				pendingAppends,
			}),
		);
	}
}

export function markDynamicGraphGroup(
	run: RunState,
	stepIndex: number,
	status: "completed" | "failed" | "running" | "stopped",
	error?: string,
	acceptance?: AcceptanceLedger,
): void {
	const { statusPayload } = run;
	const groupNode = statusPayload.workflowGraph?.nodes.find((node) => node.id === `step-${stepIndex}`);
	if (!groupNode) return;
	groupNode.status = status;
	groupNode.error = error;
	groupNode.acceptanceStatus = acceptance?.status ?? groupNode.acceptanceStatus;
}
