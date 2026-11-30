// The foreground parallel run path: worktree setup, per-task cwd and output checks, and the concurrent task runs.
import { randomUUID } from "node:crypto";
import * as path from "node:path";
import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { snapshotParentPermissionMode } from "../../../../../core/subagent-permission-inherit.ts";
import {
	resolveChildCwd,
	mapConcurrent,
	compactForegroundDetails,
	sumResultsUsage,
	sumResultsCost,
	getSingleResultOutput,
} from "../../shared/utils.ts";
import { normalizeChildSpec } from "../../shared/child-spec.ts";
import { type ChainClarifyResult, ChainClarifyComponent } from "./chain-clarify.ts";
import { type ModelInfo, toModelInfo } from "../../shared/model-info.ts";
import { runSync } from "./execution.ts";
import { captureModelSelection, resolveExecutableChildModel } from "../shared/model-fallback.ts";
import type { ModelScopeConfig } from "../shared/model-scope.ts";
import { Semaphore, DEFAULT_GLOBAL_CONCURRENCY_LIMIT, aggregateParallelOutputs } from "../shared/parallel-utils.ts";
import { recordRun } from "../shared/run-history.ts";
import {
	type Materialized,
	resolveStepBehavior,
	type ResolvedStepBehavior,
	buildChainInstructions,
	type StepOverrides,
	taskDisallowsFileUpdates,
	suppressProgressForReadOnlyTask,
	writeInitialProgressFile,
} from "../../shared/settings.ts";
import { normalizeSkillInput, discoverAvailableSkills } from "../../agents/skills.ts";
import { isAsyncAvailable, executeAsyncChain } from "../background/async-execution.ts";
import { INTERCOM_BRIDGE_MARKER, resolveSubagentIntercomTarget } from "../../intercom/intercom-bridge.ts";
import {
	resolveSingleOutputPath,
	injectSingleOutputInstruction,
	validateFileOnlyOutputMode,
	outputTargetError,
	readOnlyOutputError,
} from "../shared/single-output.ts";
import { updateForegroundNestedProjection, attachRootChildrenToSteps } from "../shared/nested-events.ts";
import {
	type WorktreeSetup,
	createWorktrees,
	findWorktreeTaskCwdConflict,
	formatWorktreeTaskCwdConflict,
	diffWorktrees,
	formatWorktreeDiffSummary,
	cleanupWorktrees,
} from "../shared/worktree.ts";
import {
	type ChildRuntimeConfig,
	type SubagentState,
	type IntercomEventBus,
	type ArtifactConfig,
	type MaxOutputConfig,
	type ResolvedControlConfig,
	type ControlEvent,
	type SingleResult,
	type AgentProgress,
	type Details,
	type ResolvedTurnBudget,
	type ResolvedToolBudget,
	type ExtensionConfig,
	type ArtifactPaths,
	resolveTopLevelParallelMaxTasks,
	resolveTopLevelParallelConcurrency,
	resolveCurrentMaxSubagentDepth,
	resolveChildMaxSubagentDepth,
	wrapForkTask,
} from "../../shared/types.ts";
import { resolveEffectiveToolBudget } from "./execution-input.ts";
import type {
	TaskParam,
	ForkSessionFileForTask,
	ForkThinkingOverrideForTask,
	ExecutionContextData,
	ExecutorDeps,
} from "./executor-types.ts";
import { createForegroundControlNotifier, maybeBuildForegroundIntercomReceipt } from "./foreground-notifications.ts";
import { updateRememberedForegroundChild, rememberForegroundRun } from "./foreground-run-registry.ts";
import { shouldForkAgent } from "./fork-policy.ts";

interface ForegroundParallelRunInput {
	tasks: Materialized<TaskParam>[];
	taskTexts: string[];
	agents: ChildRuntimeConfig[];
	ctx: ExtensionContext;
	state: SubagentState;
	intercomEvents: IntercomEventBus;
	parentSessionId: string | null;
	signal: AbortSignal | undefined;
	runId: string;
	sessionDirForIndex: (idx?: number) => string | undefined;
	sessionFileForIndex: (idx?: number) => string | undefined;
	sessionFileForTask: ForkSessionFileForTask;
	thinkingOverrideForTask: ForkThinkingOverrideForTask;
	artifactConfig: ArtifactConfig;
	artifactsDir: string;
	outputBaseDir: string;
	maxOutput?: MaxOutputConfig;
	paramsCwd: string;
	progressDir: string;
	maxSubagentDepths: number[];
	waitToolEnabled?: boolean;
	availableModels: ModelInfo[];
	modelScope?: ModelScopeConfig;
	modelOverrides: (string | undefined)[];
	modelSelections: ReturnType<typeof captureModelSelection>[];
	behaviors: Array<ReturnType<typeof resolveStepBehavior>>;
	firstProgressIndex: number;
	controlConfig: ResolvedControlConfig;
	onControlEvent?: (event: ControlEvent) => void;
	childIntercomTarget?: (agent: string, index: number) => string | undefined;
	orchestratorIntercomTarget?: string;
	communicationEnabled?: boolean;
	foregroundControl?: SubagentState["foregroundControls"] extends Map<string, infer T> ? T : never;
	concurrencyLimit: number;
	globalSemaphore?: Semaphore;
	liveResults: (SingleResult | undefined)[];
	liveProgress: (AgentProgress | undefined)[];
	onUpdate?: (r: AgentToolResult<Details>) => void;
	worktreeSetup?: WorktreeSetup;
	timeoutMs?: number;
	deadlineAt?: number;
	turnBudget?: ResolvedTurnBudget;
	toolBudgets: (ResolvedToolBudget | undefined)[];
}

export function buildParallelModeError(message: string): AgentToolResult<Details> {
	return {
		content: [{ type: "text", text: message }],
		isError: true,
		details: { mode: "parallel" as const, results: [] },
	};
}

function createParallelWorktreeSetup(
	enabled: boolean | undefined,
	cwd: string,
	runId: string,
	tasks: Materialized<TaskParam>[],
	setupHook: ExtensionConfig["worktreeSetupHook"],
	setupHookTimeoutMs: ExtensionConfig["worktreeSetupHookTimeoutMs"],
	baseDir: ExtensionConfig["worktreeBaseDir"],
): { setup?: WorktreeSetup; errorResult?: AgentToolResult<Details> } {
	if (!enabled) return {};
	try {
		return {
			setup: createWorktrees(cwd, runId, tasks.length, {
				agents: tasks.map((task) => task.agent),
				setupHook: setupHook ? { hookPath: setupHook, timeoutMs: setupHookTimeoutMs } : undefined,
				baseDir,
			}),
		};
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		return { errorResult: buildParallelModeError(message) };
	}
}

export function buildParallelWorktreeTaskCwdError(
	tasks: ReadonlyArray<{ agent: string; cwd?: string }>,
	sharedCwd: string,
): string | undefined {
	const conflict = findWorktreeTaskCwdConflict(tasks, sharedCwd);
	if (!conflict) return undefined;
	return formatWorktreeTaskCwdConflict(conflict, sharedCwd);
}

function resolveParallelTaskCwd(
	task: Materialized<TaskParam>,
	paramsCwd: string,
	worktreeSetup: WorktreeSetup | undefined,
	index: number,
): string {
	if (worktreeSetup) return worktreeSetup.worktrees[index]!.agentCwd;
	return resolveChildCwd(paramsCwd, task.cwd);
}

function buildParallelWorktreeSuffix(
	worktreeSetup: WorktreeSetup | undefined,
	artifactsDir: string,
	tasks: Materialized<TaskParam>[],
): string {
	if (!worktreeSetup) return "";
	const diffsDir = path.join(artifactsDir, "worktree-diffs");
	const diffs = diffWorktrees(
		worktreeSetup,
		tasks.map((task) => task.agent),
		diffsDir,
	);
	return formatWorktreeDiffSummary(diffs);
}

function findDuplicateParallelOutputPath(input: {
	tasks: Materialized<TaskParam>[];
	behaviors: ResolvedStepBehavior[];
	paramsCwd: string;
	ctxCwd: string;
	outputBaseDir: string;
	worktreeSetup?: WorktreeSetup;
}): string | undefined {
	const seen = new Map<string, { index: number; agent: string }>();
	for (let index = 0; index < input.tasks.length; index++) {
		const behavior = input.behaviors[index];
		if (!behavior?.output) continue;
		const task = input.tasks[index]!;
		const taskCwd = resolveParallelTaskCwd(task, input.paramsCwd, input.worktreeSetup, index);
		const outputPath = resolveSingleOutputPath(behavior.output, input.ctxCwd, taskCwd, input.outputBaseDir);
		if (!outputPath) continue;
		const previous = seen.get(outputPath);
		if (previous) {
			return `Parallel tasks ${previous.index + 1} (${previous.agent}) and ${index + 1} (${task.agent}) resolve output to the same path: ${outputPath}. Use distinct output paths.`;
		}
		seen.set(outputPath, { index, agent: task.agent });
	}
	return undefined;
}

async function runForegroundParallelTasks(input: ForegroundParallelRunInput): Promise<SingleResult[]> {
	// Pre-warm fork session files sequentially before concurrent dispatch to avoid
	// races where multiple workers simultaneously try to branch the same parent session.
	for (let i = 0; i < input.tasks.length; i++) {
		input.sessionFileForTask(input.tasks[i]!.agent, i, input.modelOverrides[i]);
	}
	return mapConcurrent(
		input.tasks,
		input.concurrencyLimit,
		async (task, index) => {
			const behavior = input.behaviors[index];
			const effectiveSkills = behavior?.skills;
			const taskCwd = resolveParallelTaskCwd(task, input.paramsCwd, input.worktreeSetup, index);
			const readInstructions = behavior
				? buildChainInstructions({ ...behavior, output: false, progress: false }, taskCwd, false)
				: { prefix: "", suffix: "" };
			const progressInstructions = behavior
				? buildChainInstructions(
						{ ...behavior, output: false, reads: false },
						input.progressDir,
						index === input.firstProgressIndex,
					)
				: { prefix: "", suffix: "" };
			const outputPath = resolveSingleOutputPath(behavior?.output, input.ctx.cwd, taskCwd, input.outputBaseDir);
			const agentConfig = input.agents.find((agent) => agent.name === task.agent);
			const taskText = injectSingleOutputInstruction(
				`${readInstructions.prefix}${input.taskTexts[index]!}${progressInstructions.suffix}`,
				outputPath,
				agentConfig,
			);
			const interruptController = new AbortController();
			if (input.foregroundControl) {
				input.foregroundControl.currentAgent = task.description || task.agent;
				input.foregroundControl.currentChildId = task.agent;
				input.foregroundControl.currentIndex = index;
				input.foregroundControl.currentActivityState = undefined;
				input.foregroundControl.updatedAt = Date.now();
				input.foregroundControl.interrupt = () => {
					if (interruptController.signal.aborted) return false;
					interruptController.abort();
					input.foregroundControl!.currentActivityState = undefined;
					input.foregroundControl!.updatedAt = Date.now();
					return true;
				};
			}
			const modelSelection =
				input.modelSelections[index] ?? captureModelSelection({ model: task.model, tier: task.tier });
			return runSync(
				input.ctx.cwd,
				normalizeChildSpec(
					{
						task: taskText,
						description: task.description,
						permissions: task.permissions,
						model: task.model,
						tier: task.tier,
						thinking: task.thinking,
						modelSelection,
						skill: task.skill,
						cwd: taskCwd,
						output: task.output,
						outputMode: task.outputMode,
						acceptance: task.acceptance,
						toolBudget: task.toolBudget,
					},
					{
						parentMode: snapshotParentPermissionMode(input.ctx.sessionManager.getSessionId() ?? undefined),
						runId: input.runId,
						index,
					},
				),
				{
					parentSessionId: input.ctx.sessionManager.getSessionId() ?? undefined,
					cwd: taskCwd,
					signal: input.signal,
					interruptSignal: interruptController.signal,
					allowIntercomDetach: agentConfig?.systemPrompt?.includes(INTERCOM_BRIDGE_MARKER) === true,
					intercomEvents: input.intercomEvents,
					runId: input.runId,
					index,
					sessionDir: input.sessionDirForIndex(index),
					sessionFile: input.sessionFileForTask(task.agent, index, input.modelOverrides[index]),
					artifactsDir: input.artifactConfig.enabled ? input.artifactsDir : undefined,
					artifactConfig: input.artifactConfig,
					maxOutput: input.maxOutput,
					outputPath,
					outputMode: behavior?.outputMode,
					maxSubagentDepth: input.maxSubagentDepths[index],
					waitToolEnabled: input.waitToolEnabled,
					controlConfig: input.controlConfig,
					onControlEvent: input.onControlEvent,
					onDetachedExit: (result) =>
						updateRememberedForegroundChild(input.state, {
							runId: input.runId,
							mode: "parallel",
							cwd: taskCwd,
							sessionId: input.parentSessionId,
							index,
							result,
							events: input.intercomEvents,
						}),
					intercomSessionName: input.childIntercomTarget?.(task.agent, index),
					orchestratorIntercomTarget: input.orchestratorIntercomTarget,
					communicationEnabled: input.communicationEnabled,
					nestedRoute: input.foregroundControl?.nestedRoute,
					modelOverride: input.modelOverrides[index],
					thinkingOverride: input.thinkingOverrideForTask(task.agent, index, input.modelOverrides[index]),
					availableModels: input.availableModels,
					preferredModelProvider: input.ctx.model?.provider,
					modelScope: input.modelScope,
					skills: effectiveSkills === false ? [] : effectiveSkills,
					acceptance: task.acceptance,
					acceptanceContext: { mode: "parallel" },
					timeoutMs: input.timeoutMs,
					deadlineAt: input.deadlineAt,
					turnBudget: input.turnBudget,
					toolBudget: input.toolBudgets[index],
					onUpdate: input.onUpdate
						? (progressUpdate) => {
								const stepResults = progressUpdate.details?.results || [];
								const stepProgress = progressUpdate.details?.progress || [];
								if (input.foregroundControl && stepProgress.length > 0) {
									const current = stepProgress[0];
									input.foregroundControl.currentAgent = task.description || task.agent;
									input.foregroundControl.currentChildId = task.agent;
									input.foregroundControl.currentIndex = index;
									input.foregroundControl.currentActivityState = current?.activityState;
									input.foregroundControl.lastActivityAt = current?.lastActivityAt;
									input.foregroundControl.currentTool = current?.currentTool;
									input.foregroundControl.currentToolStartedAt = current?.currentToolStartedAt;
									input.foregroundControl.currentPath = current?.currentPath;
									input.foregroundControl.turnCount = current?.turnCount;
									input.foregroundControl.tokens = current?.tokens;
									input.foregroundControl.toolCount = current?.toolCount;
									input.foregroundControl.updatedAt = Date.now();
								}
								if (stepResults.length > 0) input.liveResults[index] = stepResults[0];
								if (stepProgress.length > 0) input.liveProgress[index] = stepProgress[0];
								const mergedResults = input.liveResults.filter(
									(result): result is SingleResult => result !== undefined,
								);
								const mergedProgress = input.liveProgress.filter(
									(progress): progress is AgentProgress => progress !== undefined,
								);
								input.onUpdate?.({
									content: progressUpdate.content,
									details: {
										mode: "parallel",
										results: mergedResults,
										progress: mergedProgress,
										controlEvents: progressUpdate.details?.controlEvents,
										totalSteps: input.tasks.length,
									},
								});
							}
						: undefined,
				},
			).finally(() => {
				if (input.foregroundControl?.currentIndex === index) {
					input.foregroundControl.interrupt = undefined;
					input.foregroundControl.updatedAt = Date.now();
				}
			});
		},
		input.globalSemaphore,
		{
			signal: input.signal,
			onAbort: (task) => ({
				agent: task.agent,
				task: task.task ?? "",
				exitCode: 1,
				messages: [],
				usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 0 },
				error: "Subagent launch cancelled.",
			}),
		},
	);
}

export async function runParallelPath(
	data: ExecutionContextData,
	deps: ExecutorDeps,
): Promise<AgentToolResult<Details>> {
	const {
		params,
		effectiveCwd,
		agents,
		ctx,
		signal,
		runId,
		sessionDirForIndex,
		sessionFileForIndex,
		sessionFileForTask,
		thinkingOverrideForTask,
		artifactConfig,
		artifactsDir,
		backgroundRequestedWhileClarifying,
		onUpdate,
		sessionRoot,
		controlConfig,
		contextPolicy,
	} = data;
	const onControlEvent = createForegroundControlNotifier(data, deps);
	const childIntercomTarget = data.intercomBridge.active ? resolveSubagentIntercomTarget : undefined;
	const allProgress: AgentProgress[] = [];
	const allArtifactPaths: ArtifactPaths[] = [];
	const tasks = params.tasks!;
	const maxParallelTasks = resolveTopLevelParallelMaxTasks(deps.config.parallel?.maxTasks);
	const parallelConcurrency = resolveTopLevelParallelConcurrency(
		params.concurrency,
		deps.config.parallel?.concurrency,
	);

	if (tasks.length > maxParallelTasks)
		return {
			content: [{ type: "text", text: `Max ${maxParallelTasks} tasks` }],
			isError: true,
			details: { mode: "parallel" as const, results: [] },
		};

	const agentConfigs: ChildRuntimeConfig[] = [];
	for (const t of tasks) {
		const config = agents.find((a) => a.name === t.agent);
		if (!config) {
			return {
				content: [{ type: "text", text: `Unknown agent: ${t.agent}` }],
				isError: true,
				details: { mode: "parallel" as const, results: [] },
			};
		}
		agentConfigs.push(config);
	}

	const currentMaxSubagentDepth = resolveCurrentMaxSubagentDepth(deps.config.maxSubagentDepth);
	const maxSubagentDepths = agentConfigs.map((config) =>
		resolveChildMaxSubagentDepth(currentMaxSubagentDepth, config.maxSubagentDepth),
	);
	const toolBudgets: (ResolvedToolBudget | undefined)[] = [];
	for (let index = 0; index < tasks.length; index++) {
		const resolved = resolveEffectiveToolBudget({
			stepBudget: tasks[index]?.toolBudget,
			runBudget: data.toolBudget,
			agentBudget: agentConfigs[index]?.toolBudget,
			configBudget: data.configToolBudget,
		});
		if (resolved.error) return buildParallelModeError(resolved.error);
		toolBudgets.push(resolved.toolBudget);
	}

	if (params.worktree) {
		const worktreeTaskCwdError = buildParallelWorktreeTaskCwdError(tasks, effectiveCwd);
		if (worktreeTaskCwdError) return buildParallelModeError(worktreeTaskCwdError);
	}

	const currentProvider = ctx.model?.provider;
	const availableModels: ModelInfo[] = ctx.modelRegistry.getAvailable().map(toModelInfo);
	let taskTexts = tasks.map((t) => t.task);
	const skillOverrides: (string[] | false | undefined)[] = tasks.map((t) => normalizeSkillInput(t.skill));
	const behaviorOverrides: StepOverrides[] = tasks.map((task, index) => ({
		...(task.output !== undefined && task.output !== true ? { output: task.output } : {}),
		...(task.outputMode !== undefined ? { outputMode: task.outputMode } : {}),
		...(task.reads !== undefined && task.reads !== true ? { reads: task.reads } : {}),
		...(task.progress !== undefined ? { progress: task.progress } : {}),
		...(skillOverrides[index] !== undefined ? { skills: skillOverrides[index] } : {}),
	}));
	const modelSelections = tasks.map((task) => captureModelSelection({ model: task.model, tier: task.tier }));
	const modelOverrides: (string | undefined)[] = tasks.map((task, index) =>
		resolveExecutableChildModel({
			modelSelection: modelSelections[index],
			model: task.model,
			tier: task.tier,
			thinking: task.thinking,
			availableModels,
			preferredProvider: currentProvider,
		}),
	);

	if (params.clarify === true && ctx.hasUI) {
		const behaviors = agentConfigs.map((_c, i) => resolveStepBehavior(behaviorOverrides[i]!));
		const availableSkills = discoverAvailableSkills(effectiveCwd);

		const result = await ctx.ui.custom<ChainClarifyResult>(
			(tui, theme, _kb, done) =>
				new ChainClarifyComponent(
					tui,
					theme,
					agentConfigs,
					taskTexts,
					"",
					undefined,
					behaviors,
					availableModels,
					currentProvider,
					availableSkills,
					done,
					"parallel",
				),
			{ overlay: true, overlayOptions: { anchor: "center", width: 84, maxHeight: "80%" } },
		);

		if (!result || !result.confirmed) {
			return { content: [{ type: "text", text: "Cancelled" }], details: { mode: "parallel", results: [] } };
		}

		taskTexts = result.templates;
		for (let i = 0; i < result.behaviorOverrides.length; i++) {
			const override = result.behaviorOverrides[i];
			if (override?.output !== undefined) behaviorOverrides[i]!.output = override.output;
			if (override?.reads !== undefined) behaviorOverrides[i]!.reads = override.reads;
			if (override?.progress !== undefined) behaviorOverrides[i]!.progress = override.progress;
			if (override?.skills !== undefined) {
				skillOverrides[i] = override.skills;
				behaviorOverrides[i]!.skills = override.skills;
			}
		}

		if (result.runInBackground) {
			if (!isAsyncAvailable()) {
				return {
					content: [
						{
							type: "text",
							text: "Background mode requires upstream jiti for TypeScript execution but it could not be found. Ensure the pi-subagents package dependencies are installed.",
						},
					],
					isError: true,
					details: { mode: "parallel" as const, results: [] },
				};
			}
			const id = randomUUID();
			const asyncCtx = {
				pi: deps.pi,
				cwd: ctx.cwd,
				currentSessionId: deps.state.currentSessionId!,
				parentSessionId: ctx.sessionManager.getSessionId() ?? undefined,
				currentModelProvider: ctx.model?.provider,
				currentModel: ctx.model,
				modelScope: data.modelScope,
			};
			const parallelTasks = tasks.map((t, i) => {
				const taskText = shouldForkAgent(contextPolicy, t.agent) ? wrapForkTask(taskTexts[i]!) : taskTexts[i]!;
				const progress = taskDisallowsFileUpdates(taskText) ? false : behaviorOverrides[i]?.progress;
				return {
					agent: t.agent,
					task: taskText,
					description: t.description,
					permissions: t.permissions,
					cwd: t.cwd,
					model: t.model,
					tier: t.tier,
					thinking: t.thinking,
					...(skillOverrides[i] !== undefined ? { skill: skillOverrides[i] } : {}),
					...(behaviorOverrides[i]?.output !== undefined ? { output: behaviorOverrides[i]!.output } : {}),
					...(behaviorOverrides[i]?.outputMode !== undefined
						? { outputMode: behaviorOverrides[i]!.outputMode }
						: {}),
					...(behaviorOverrides[i]?.reads !== undefined ? { reads: behaviorOverrides[i]!.reads } : {}),
					...(progress !== undefined ? { progress } : {}),
					...(t.toolBudget !== undefined ? { toolBudget: t.toolBudget } : {}),
					...(t.acceptance !== undefined ? { acceptance: t.acceptance } : {}),
				};
			});
			return executeAsyncChain(id, {
				chain: [{ parallel: parallelTasks, concurrency: parallelConcurrency, worktree: params.worktree }],
				resultMode: "parallel",
				goal: taskTexts[0] ?? "",
				communicationEnabled: data.intercomBridge.communicationEnabled,
				ctx: asyncCtx,
				availableModels,
				cwd: effectiveCwd,
				maxOutput: params.maxOutput,
				artifactsDir: artifactConfig.enabled ? artifactsDir : undefined,
				artifactConfig,
				sessionRoot,
				chainSkills: [],
				sessionFilesByFlatIndex: tasks.map((task, index) =>
					sessionFileForTask(task.agent, index, modelOverrides[index]),
				),
				thinkingOverridesByFlatIndex: tasks.map((task, index) =>
					thinkingOverrideForTask(task.agent, index, modelOverrides[index]),
				),
				maxSubagentDepth: currentMaxSubagentDepth,
				waitToolEnabled: deps.waitToolEnabled,
				worktreeSetupHook: deps.config.worktreeSetupHook,
				worktreeSetupHookTimeoutMs: deps.config.worktreeSetupHookTimeoutMs,
				worktreeBaseDir: deps.config.worktreeBaseDir,
				controlConfig,
				controlIntercomTarget: data.intercomBridge.active ? data.intercomBridge.orchestratorTarget : undefined,
				childIntercomTarget: data.intercomBridge.active
					? (agent, index) => resolveSubagentIntercomTarget(id, agent, index)
					: undefined,
				timeoutMs: data.timeoutMs,
				turnBudget: data.turnBudget,
				globalConcurrencyLimit: deps.config.globalConcurrencyLimit,
			});
		}
	}

	const behaviors = agentConfigs.map((_config, index) =>
		suppressProgressForReadOnlyTask(resolveStepBehavior(behaviorOverrides[index]!), taskTexts[index]),
	);
	const firstProgressIndex = behaviors.findIndex((behavior) => behavior.progress);
	const liveResults: (SingleResult | undefined)[] = new Array(tasks.length).fill(undefined);
	const liveProgress: (AgentProgress | undefined)[] = new Array(tasks.length).fill(undefined);
	const foregroundControl = deps.state.foregroundControls.get(runId);
	const { setup: worktreeSetup, errorResult } = createParallelWorktreeSetup(
		params.worktree,
		effectiveCwd,
		runId,
		tasks,
		deps.config.worktreeSetupHook,
		deps.config.worktreeSetupHookTimeoutMs,
		deps.config.worktreeBaseDir,
	);
	if (errorResult) return errorResult;

	try {
		const outputBaseDir = path.join(artifactsDir, "outputs", runId);
		const duplicateOutputError = findDuplicateParallelOutputPath({
			tasks,
			behaviors,
			paramsCwd: effectiveCwd,
			ctxCwd: ctx.cwd,
			outputBaseDir,
			worktreeSetup,
		});
		if (duplicateOutputError) return buildParallelModeError(duplicateOutputError);
		for (let index = 0; index < tasks.length; index++) {
			const taskCwd = resolveParallelTaskCwd(tasks[index]!, effectiveCwd, worktreeSetup, index);
			const outputPath = resolveSingleOutputPath(behaviors[index]?.output, ctx.cwd, taskCwd, outputBaseDir);
			const validationError =
				validateFileOnlyOutputMode(
					behaviors[index]?.outputMode,
					outputPath,
					`Parallel task ${index + 1} (${tasks[index]!.agent})`,
				) ??
				outputTargetError(outputPath, ctx.cwd) ??
				readOnlyOutputError(outputPath, outputBaseDir, ctx.sessionManager.getSessionId() ?? undefined);
			if (validationError) return buildParallelModeError(validationError);
		}

		const parallelProgressPrecreated = firstProgressIndex !== -1;
		const parallelProgressDir = path.join(artifactsDir, "progress", runId);
		if (parallelProgressPrecreated) writeInitialProgressFile(parallelProgressDir);

		for (let i = 0; i < taskTexts.length; i++) {
			if (shouldForkAgent(contextPolicy, tasks[i]!.agent)) taskTexts[i] = wrapForkTask(taskTexts[i]!);
		}

		const deadlineAt = data.deadlineAt ?? (data.timeoutMs !== undefined ? Date.now() + data.timeoutMs : undefined);
		const results = await runForegroundParallelTasks({
			tasks,
			taskTexts,
			agents,
			ctx,
			state: deps.state,
			intercomEvents: deps.pi.events,
			parentSessionId: ctx.sessionManager.getSessionId() ?? undefined,
			signal,
			runId,
			sessionDirForIndex,
			sessionFileForIndex,
			sessionFileForTask,
			thinkingOverrideForTask,
			artifactConfig,
			artifactsDir,
			outputBaseDir,
			maxOutput: params.maxOutput,
			paramsCwd: effectiveCwd,
			progressDir: parallelProgressDir,
			availableModels,
			modelScope: data.modelScope,
			modelOverrides,
			modelSelections,
			behaviors,
			firstProgressIndex: parallelProgressPrecreated ? -1 : firstProgressIndex,
			controlConfig,
			onControlEvent,
			childIntercomTarget: childIntercomTarget
				? (agent, index) => childIntercomTarget(runId, agent, index)
				: undefined,
			orchestratorIntercomTarget: data.intercomBridge.active ? data.intercomBridge.orchestratorTarget : undefined,
			communicationEnabled: data.intercomBridge.communicationEnabled,
			foregroundControl,
			concurrencyLimit: parallelConcurrency,
			globalSemaphore: new Semaphore(deps.config.globalConcurrencyLimit ?? DEFAULT_GLOBAL_CONCURRENCY_LIMIT),
			maxSubagentDepths,
			waitToolEnabled: deps.waitToolEnabled,
			liveResults,
			liveProgress,
			onUpdate,
			worktreeSetup,
			timeoutMs: data.timeoutMs,
			deadlineAt,
			turnBudget: data.turnBudget,
			toolBudgets,
		});
		for (let i = 0; i < results.length; i++) {
			const run = results[i]!;
			recordRun(run.agent, taskTexts[i]!, run.exitCode, run.progressSummary?.durationMs ?? 0);
		}

		for (const result of results) {
			if (result.progress) allProgress.push(result.progress);
			if (result.artifactPaths) allArtifactPaths.push(result.artifactPaths);
		}

		if (foregroundControl) {
			updateForegroundNestedProjection(foregroundControl);
			attachRootChildrenToSteps(runId, results, foregroundControl.nestedChildren);
		}
		const interrupted = results.find((result) => result.interrupted);
		const details = compactForegroundDetails({
			mode: "parallel",
			runId,
			results,
			progress: params.includeProgress ? allProgress : undefined,
			artifacts: allArtifactPaths.length ? { dir: artifactsDir, files: allArtifactPaths } : undefined,
			totalChildUsage: sumResultsUsage(results),
			totalCost: sumResultsCost(results),
		});
		rememberForegroundRun(deps.state, {
			runId,
			mode: "parallel",
			cwd: effectiveCwd,
			sessionId: data.parentSessionId,
			results: details.results,
		});
		if (interrupted) {
			return {
				content: [
					{
						type: "text",
						text: `Parallel run paused after interrupt (${interrupted.agent}). Waiting for explicit next action.`,
					},
				],
				details,
			};
		}
		const detachedIndex = results.findIndex((result) => result.detached);
		const detached = detachedIndex >= 0 ? results[detachedIndex] : undefined;
		if (detached) {
			return {
				content: [
					{
						type: "text",
						text: `Parallel run detached for intercom coordination (${detached.agent}). Reply to the supervisor request first, then wait with subagent_wait({ id: "${runId}" }). Use subagent({ action: "status", id: "${runId}" }) to recover the result; do not resume or launch a replacement while it remains detached.`,
					},
				],
				details,
			};
		}

		if (foregroundControl) updateForegroundNestedProjection(foregroundControl);
		const intercomReceipt = await maybeBuildForegroundIntercomReceipt({
			pi: deps.pi,
			intercomBridge: data.intercomBridge,
			runId,
			mode: "parallel",
			details,
			...(foregroundControl?.nestedChildren?.length ? { nestedChildren: foregroundControl.nestedChildren } : {}),
		});
		if (intercomReceipt) {
			return {
				content: [{ type: "text", text: intercomReceipt.text }],
				details: intercomReceipt.details,
			};
		}

		const worktreeSuffix = buildParallelWorktreeSuffix(worktreeSetup, artifactsDir, tasks);
		const ok = results.filter((result) => result.exitCode === 0).length;
		const downgradeNote = backgroundRequestedWhileClarifying
			? " (background requested, but clarify kept this run foreground)"
			: "";
		const aggregatedOutput = aggregateParallelOutputs(
			results.map((result) => ({
				agent: result.agent,
				output: result.truncation?.text || getSingleResultOutput(result),
				exitCode: result.exitCode,
				error: result.error,
				timedOut: result.timedOut,
			})),
			(i, agent) => `=== Task ${i + 1}: ${agent} ===`,
		);

		const summary = `${ok}/${results.length} succeeded${downgradeNote}`;
		const fullContent = worktreeSuffix
			? `${summary}\n\n${aggregatedOutput}\n\n${worktreeSuffix}`
			: `${summary}\n\n${aggregatedOutput}`;

		return {
			content: [{ type: "text", text: fullContent }],
			details,
		};
	} finally {
		if (worktreeSetup) cleanupWorktrees(worktreeSetup);
	}
}
