import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { snapshotParentPermissionMode } from "../../../../../core/subagent-permission-inherit.ts";
import { subagentCommunicationEnabled } from "../../../../../core/settings-manager.ts";
import { removeOnExit } from "../../../../../core/temp-files.ts";
import { getAgentDir } from "../../shared/utils.ts";
import { normalizeChildSpec } from "../../shared/child-spec.ts";
import { ensureArtifactsDir, getArtifactsDir } from "../../shared/artifacts.ts";
import { ChainClarifyComponent, type ChainClarifyResult } from "./chain-clarify.ts";
import { resolveSubagentRequestParams } from "./request-params.ts";
import { toModelInfo, type ModelInfo } from "../../shared/model-info.ts";
import { executeChain } from "./chain-execution.ts";
import { buildDoctorReport } from "../../extension/doctor.ts";
import { clearPendingForegroundControlNotices } from "../../extension/control-notices.ts";
import { runSync } from "./execution.ts";
import { handleWatchdogToolAction, WATCHDOG_TOOL_ACTIONS } from "../../watchdog/tool-actions.ts";
import {
	buildModelCandidates,
	captureModelSelection,
	resolveEffectiveSubagentModel,
	resolveExecutableChildModel,
} from "../shared/model-fallback.ts";
import { recordRun } from "../shared/run-history.ts";
import {
	getStepAgents,
	isParallelStep,
	isDynamicParallelStep,
	resolveStepBehavior,
	type MaterializedChainStep,
	type MaterializedSequentialStep,
	type SequentialStep,
} from "../../shared/settings.ts";
import { discoverAvailableSkills, normalizeSkillInput } from "../../agents/skills.ts";
import {
	executeAsyncChain,
	executeAsyncSingle,
	formatAsyncStartedMessage,
	isAsyncAvailable,
} from "../background/async-execution.ts";
import { restorePersistedAcceptance, validateExecutionAcceptance } from "../shared/acceptance.ts";
import { createForkContextResolver, forkedChildRequiresThinkingOff } from "../../shared/fork-context.ts";
import { resolveCurrentSessionId } from "../../shared/session-identity.ts";
import {
	applyIntercomBridgeToAgent,
	resolveIntercomBridge,
	resolveIntercomSessionTarget,
	resolveSubagentIntercomTarget,
} from "../../intercom/intercom-bridge.ts";
import { resolveControlConfig } from "../shared/subagent-control.ts";
import { resolveTurnBudgetConfig } from "../shared/turn-budget.ts";
import {
	finalizeSingleOutput,
	injectSingleOutputInstruction,
	normalizeSingleOutputOverride,
	outputTargetError,
	readOnlyOutputError,
	resolveSingleOutputPath,
	validateFileOnlyOutputMode,
} from "../shared/single-output.ts";
import {
	compactForegroundDetails,
	getSingleResultOutput,
	readStatus,
	resolveChildCwd,
	sumResultsCost,
	sumResultsUsage,
} from "../../shared/utils.ts";
import { deliverSubagentIntercomMessageEvent } from "../../intercom/result-intercom.ts";
import {
	buildRevivedAsyncTask,
	interruptLiveAsyncResumeTarget,
	resolveAsyncResumeTarget,
	resolveAsyncRunLocation,
} from "../background/async-resume.ts";
import { remainingSteeringRecoveryLimits } from "../background/steering.ts";
import { steerAsyncRun } from "./async-steering-action.ts";
import { resolveAsyncRootResultPath } from "../background/chain-root-attachment.ts";
import {
	attachRootChildrenToSteps,
	createNestedRoute,
	resolveInheritedNestedRouteFromEnv,
	resolveNestedParentAddressFromEnv,
	updateForegroundNestedProjection,
	writeNestedEvent,
} from "../shared/nested-events.ts";
import { resolveSubagentRunId, type ResolvedSubagentRunId } from "../background/run-id-resolver.ts";
import { inspectSubagentStatus } from "../background/run-status.ts";
import { subagentLaunchRunsAsync } from "../background/top-level-async.ts";
import { findWorktreeTaskCwdConflict, formatWorktreeTaskCwdConflict } from "../shared/worktree.ts";
import {
	type AgentProgress,
	type ArtifactConfig,
	type ArtifactPaths,
	type Details,
	type ExtensionConfig,
	type SingleResult,
	type ChildSpec,
	type ChildRuntimeConfig,
	type SubagentRunMode,
	type SubagentState,
	ASYNC_DIR,
	DEFAULT_ARTIFACT_CONFIG,
	DEFAULT_FORK_PREAMBLE,
	RESULTS_DIR,
	SUBAGENT_ACTIONS,
	checkSubagentDepth,
	resolveMaxSubagentSpawnsPerSession,
	resolveTopLevelParallelConcurrency,
	resolveTopLevelParallelMaxTasks,
	resolveChildMaxSubagentDepth,
	resolveCurrentMaxSubagentDepth,
	wrapForkTask,
} from "../../shared/types.ts";
import { appendStepToAsyncChain, stopAsyncRun, interruptAsyncRun } from "./async-run-control.ts";
import {
	resolveToolBudget,
	resolveEffectiveToolBudget,
	toExecutionErrorResult,
	normalizeRepeatedParallelCounts,
	buildRequestedModeError,
	internalizePromptDrivenChildren,
	resolveForegroundTimeout,
	validateExecutionInput,
	validateExecutionChainBindings,
} from "./execution-input.ts";
import type {
	ExecutorDeps,
	SubagentParamsLike,
	ExecutionContextData,
	ForkSessionFileForTask,
	ForkThinkingOverrideForTask,
} from "./executor-types.ts";
import { createForegroundControlNotifier, maybeBuildForegroundIntercomReceipt } from "./foreground-notifications.ts";
import {
	updateRememberedForegroundChild,
	rememberForegroundRun,
	getForegroundControl,
	foregroundStatusResult,
} from "./foreground-run-registry.ts";
import {
	resolveExplicitContextPolicy,
	wrapChainTasksForFork,
	shouldForkAgent,
	collectChainSessionFiles,
	collectChainThinkingOverrides,
	resolveAgentDefaultContextPolicy,
	preflightForkSessionsForStaticTasks,
	withForkContext,
	withForkThinkingNotes,
} from "./fork-policy.ts";
import {
	type NoRecordedChildConfig,
	type NestedResumeSourceTarget,
	nestedResolutionScopeForExecutor,
	resumeLiveNestedRun,
	resolveNestedResumeTarget,
	steerNestedRun,
	interruptNestedRun,
} from "./nested-run-control.ts";
import { buildParallelModeError, buildParallelWorktreeTaskCwdError, runParallelPath } from "./parallel-run.ts";
export type { SubagentParamsLike } from "./executor-types.ts";

const MUTATING_MANAGEMENT_ACTIONS = new Set(["create", "update", "delete", "eject", "disable", "enable", "reset"]);

function resolveRequestedCwd(runtimeCwd: string, requestedCwd: string | undefined): string {
	return requestedCwd ? path.resolve(runtimeCwd, requestedCwd) : runtimeCwd;
}

function trustedSessionRootsForStatus(ctx: ExtensionContext, deps: ExecutorDeps): string[] {
	const roots = deps.config.defaultSessionDir ? [path.resolve(deps.expandTilde(deps.config.defaultSessionDir))] : [];
	const parentSessionFile = ctx.sessionManager.getSessionFile() ?? null;
	if (parentSessionFile) roots.push(deps.getSubagentSessionRoot(parentSessionFile));
	return [...new Set(roots)];
}

function reserveSubagentSpawns(input: {
	state: SubagentState;
	config: ExtensionConfig;
	sessionId: string | null;
	requested: number;
	mode: "single" | "parallel" | "chain";
}): AgentToolResult<Details> | undefined {
	if (input.requested <= 0) return undefined;
	const maxSpawns = resolveMaxSubagentSpawnsPerSession(input.config.maxSubagentSpawnsPerSession);
	if (maxSpawns === undefined) return undefined;
	if (input.state.subagentSpawns?.sessionId !== input.sessionId) {
		input.state.subagentSpawns = { sessionId: input.sessionId, count: 0 };
	}
	const used = input.state.subagentSpawns.count;
	if (used + input.requested > maxSpawns) {
		return {
			content: [
				{
					type: "text",
					text: `Subagent spawn limit reached for this session (${used}/${maxSpawns} used, ${input.requested} requested). Complete the work directly or start a new session.`,
				},
			],
			isError: true,
			details: { mode: input.mode, results: [] },
		};
	}
	input.state.subagentSpawns.count = used + input.requested;
	return undefined;
}

function countRequestedSubagentSpawns(params: SubagentParamsLike, config: ExtensionConfig): number {
	if (params.tasks) return params.tasks.length;
	if (params.chain) {
		return params.chain.reduce((total, step) => {
			if (isDynamicParallelStep(step))
				return total + (step.expand.maxItems ?? config.chain?.dynamicFanout?.maxItems ?? 0);
			return total + getStepAgents(step).length;
		}, 0);
	}
	return params.agent ? 1 : 0;
}

function resolveForegroundResumeTarget(
	params: SubagentParamsLike,
	state: SubagentState,
):
	| {
			runId: string;
			mode: "single" | "parallel" | "chain";
			state: "complete";
			agent: string;
			index: number;
			intercomTarget: string;
			cwd: string;
			sessionFile: string;
	  }
	| undefined {
	const requested = (params.id ?? params.runId)?.trim();
	if (!requested || !state.foregroundRuns?.size || !state.currentSessionId) return undefined;
	const sessionRuns = [...state.foregroundRuns.values()].filter((run) => run.sessionId === state.currentSessionId);
	const direct = sessionRuns.find((run) => run.runId === requested);
	const matches = direct ? [direct] : sessionRuns.filter((run) => run.runId.startsWith(requested));
	if (matches.length === 0) return undefined;
	if (matches.length > 1)
		throw new Error(
			`Ambiguous foreground run id prefix '${requested}' matched: ${matches.map((run) => run.runId).join(", ")}. Provide a longer id.`,
		);
	const run = matches[0]!;
	if (run.children.some((child) => child.status === "detached"))
		throw new Error(
			`Foreground run '${run.runId}' is detached for intercom coordination and cannot be revived safely while any child may still be live. Reply to the supervisor request first, then wait with subagent_wait({ id: "${run.runId}" }); use status to recover the result and do not launch a replacement while it remains detached.`,
		);
	if (run.children.length > 1 && params.index === undefined)
		throw new Error(
			`Foreground run '${run.runId}' has ${run.children.length} children. Provide index to choose one.`,
		);
	const index = params.index ?? 0;
	if (!Number.isInteger(index)) throw new Error(`Foreground run '${run.runId}' index must be an integer.`);
	if (index < 0 || index >= run.children.length)
		throw new Error(
			`Foreground run '${run.runId}' has ${run.children.length} children. Index ${index} is out of range.`,
		);
	const child = run.children[index]!;
	if (!child.sessionFile)
		throw new Error(
			`Foreground run '${run.runId}' child ${index} does not have a persisted session file to resume from.`,
		);
	if (path.extname(child.sessionFile) !== ".jsonl")
		throw new Error(
			`Foreground run '${run.runId}' child ${index} session file must be a .jsonl file: ${child.sessionFile}`,
		);
	const sessionFile = path.resolve(child.sessionFile);
	if (!fs.existsSync(sessionFile))
		throw new Error(`Foreground run '${run.runId}' child ${index} session file does not exist: ${child.sessionFile}`);
	return {
		runId: run.runId,
		mode: run.mode,
		state: "complete",
		agent: child.agent,
		index,
		intercomTarget: resolveSubagentIntercomTarget(run.runId, child.agent, index),
		cwd: run.cwd,
		sessionFile,
	};
}

type AsyncResumeSourceTarget = ReturnType<typeof resolveAsyncResumeTarget> & { source: "async" };
type ForegroundResumeSourceTarget = NonNullable<ReturnType<typeof resolveForegroundResumeTarget>> & {
	kind: "revive";
	source: "foreground";
} & NoRecordedChildConfig;
type ResumeSourceTarget = AsyncResumeSourceTarget | ForegroundResumeSourceTarget | NestedResumeSourceTarget;

function isAsyncRunNotFound(error: unknown): boolean {
	return error instanceof Error && error.message.startsWith("Async run not found.");
}

function isResumeAmbiguity(error: unknown): boolean {
	return error instanceof Error && /Ambiguous .*run id prefix/.test(error.message);
}

function resumeTargetExact(target: { runId: string } | undefined, requested: string): boolean {
	return target?.runId === requested;
}

function escapeRegExp(value: string): string {
	return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function isExactResumeError(error: unknown, source: "async" | "foreground", requested: string): boolean {
	if (!(error instanceof Error) || !requested) return false;
	return new RegExp(`\\b${source} run '${escapeRegExp(requested)}'`, "i").test(error.message);
}

function resolveResumeTarget(
	params: SubagentParamsLike,
	state: SubagentState,
	options: { asyncRequireSessionFile?: boolean } = {},
): ResumeSourceTarget {
	const requested = (params.id ?? params.runId)?.trim() ?? "";
	let foregroundTarget: ForegroundResumeSourceTarget | undefined;
	let foregroundError: unknown;
	let asyncTarget: AsyncResumeSourceTarget | undefined;
	let asyncError: unknown;

	try {
		const target = resolveForegroundResumeTarget(params, state);
		if (target) foregroundTarget = { kind: "revive", source: "foreground", ...target };
	} catch (error) {
		foregroundError = error;
	}
	try {
		asyncTarget = {
			source: "async",
			...resolveAsyncResumeTarget(params, {}, { requireSessionFile: options.asyncRequireSessionFile }),
		};
	} catch (error) {
		asyncError = error;
	}

	if (foregroundTarget && asyncTarget) {
		const foregroundExact = resumeTargetExact(foregroundTarget, requested);
		const asyncExact = resumeTargetExact(asyncTarget, requested);
		if (foregroundExact && !asyncExact) return foregroundTarget;
		if (asyncExact && !foregroundExact) return asyncTarget;
		throw new Error(
			`Resume id '${requested}' is ambiguous between foreground run '${foregroundTarget.runId}' and async run '${asyncTarget.runId}'. Provide a full run id.`,
		);
	}
	if (foregroundTarget) {
		if (isExactResumeError(asyncError, "async", requested)) throw asyncError;
		if (isResumeAmbiguity(asyncError) && !resumeTargetExact(foregroundTarget, requested)) throw asyncError;
		return foregroundTarget;
	}
	if (asyncTarget) {
		if (isExactResumeError(foregroundError, "foreground", requested)) throw foregroundError;
		if (isResumeAmbiguity(foregroundError) && !resumeTargetExact(asyncTarget, requested)) throw foregroundError;
		return asyncTarget;
	}
	if (foregroundError && !isAsyncRunNotFound(asyncError)) throw foregroundError;
	if (foregroundError) throw foregroundError;
	if (asyncError) throw asyncError;
	throw new Error("Run not found. Provide id or runId.");
}

async function resumeAsyncRun(input: {
	params: SubagentParamsLike;
	requestCwd: string;
	ctx: ExtensionContext;
	deps: ExecutorDeps;
	absoluteDeadlineAt?: number;
}): Promise<AgentToolResult<Details>> {
	const followUp = (input.params.message ?? input.params.task ?? "").trim();
	const attachChain =
		(input.params.chain?.length ?? 0) > 0 ? (input.params.chain as MaterializedChainStep[]) : undefined;
	if (!followUp && !attachChain) {
		return {
			content: [{ type: "text", text: "action='resume' requires message." }],
			isError: true,
			details: { mode: "management", results: [] },
		};
	}
	const acceptanceErrors = validateExecutionAcceptance(input.params);
	if (acceptanceErrors.length > 0) {
		return {
			content: [{ type: "text", text: `Cannot resume: ${acceptanceErrors.join(" ")}` }],
			isError: true,
			details: { mode: "management", results: [] },
		};
	}
	input.deps.state.currentSessionId = resolveCurrentSessionId(input.ctx.sessionManager);

	let target: ResumeSourceTarget;
	const parentSessionFile = input.ctx.sessionManager.getSessionFile() ?? null;
	try {
		const requestedId = input.params.id ?? input.params.runId;
		let resolved: ResolvedSubagentRunId | undefined;
		try {
			resolved = requestedId
				? resolveSubagentRunId(requestedId, {
						state: input.deps.state,
						nested: nestedResolutionScopeForExecutor(input.deps),
					})
				: undefined;
		} catch (error) {
			const message = error instanceof Error ? error.message : "";
			const asyncMatches = message.match(/async:/g)?.length ?? 0;
			if (!isResumeAmbiguity(error) || !message.includes("foreground:") || asyncMatches !== 1) throw error;
		}
		if (resolved?.kind === "nested") {
			if (attachChain) {
				return {
					content: [
						{
							type: "text",
							text: "Attaching a running subagent as a chain root is currently available for top-level async runs only.",
						},
					],
					isError: true,
					details: { mode: "management", results: [] },
				};
			}
			if (resolved.match.run.state === "running" || resolved.match.run.state === "queued") {
				return resumeLiveNestedRun({ target: resolved, message: followUp });
			}
			const trustedSessionRoots = [
				...(input.deps.config.defaultSessionDir
					? [path.resolve(input.deps.expandTilde(input.deps.config.defaultSessionDir))]
					: []),
				...(parentSessionFile ? [input.deps.getSubagentSessionRoot(parentSessionFile)] : []),
			];
			target = resolveNestedResumeTarget(resolved, trustedSessionRoots);
		} else {
			target = resolveResumeTarget(input.params, input.deps.state, { asyncRequireSessionFile: !attachChain });
		}
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		return {
			content: [{ type: "text", text: message }],
			isError: true,
			details: { mode: "management", results: [] },
		};
	}

	if (target.kind === "live" && !attachChain) {
		const interrupt = interruptLiveAsyncResumeTarget({
			target,
			state: input.deps.state,
			kill: input.deps.kill,
			resultsDir: RESULTS_DIR,
		});
		if (!interrupt.ok) {
			return {
				content: [{ type: "text", text: interrupt.message }],
				isError: true,
				details: { mode: "management", results: [] },
			};
		}
		const delivered = await deliverSubagentIntercomMessageEvent(
			input.deps.pi.events,
			target.intercomTarget,
			`Follow-up for async run ${target.runId} (${target.agent}):\n\n${followUp}`,
			500,
			{ source: "async-resume", runId: target.runId, agent: target.agent, index: target.index },
		);
		if (delivered) {
			return {
				content: [
					{
						type: "text",
						text: [
							`Interrupted live async child, then delivered follow-up.`,
							`Run: ${target.runId}`,
							`Intercom target: ${target.intercomTarget}`,
						].join("\n"),
					},
				],
				details: { mode: "management", results: [] },
			};
		}
		return {
			content: [
				{
					type: "text",
					text: [
						`Async child appears live but its intercom target is not registered.`,
						`Run: ${target.runId}`,
						`Intercom target: ${target.intercomTarget}`,
						`Wait for completion, then retry action='resume'.`,
					].join("\n"),
				},
			],
			isError: true,
			details: { mode: "management", results: [] },
		};
	}

	const { blocked, depth, maxDepth } = checkSubagentDepth(input.deps.config.maxSubagentDepth);
	if (blocked) {
		return {
			content: [
				{
					type: "text",
					text: `Nested subagent resume blocked (depth=${depth}, max=${maxDepth}). Complete the follow-up directly instead.`,
				},
			],
			isError: true,
			details: { mode: "management", results: [] },
		};
	}

	input.deps.state.currentSessionId = resolveCurrentSessionId(input.ctx.sessionManager);
	const effectiveCwd = target.cwd ?? input.requestCwd;
	const modelScope = undefined;
	const sessionName = resolveIntercomSessionTarget(
		input.deps.pi.getSessionName(),
		input.ctx.sessionManager.getSessionId(),
	);
	const intercomBridge = resolveIntercomBridge({
		config: input.deps.config.intercomBridge,
		cwd: input.requestCwd,
		context: input.params.context,
		orchestratorTarget: sessionName,
	});
	const recoveryDescriptor = "recoveryDescriptor" in target ? target.recoveryDescriptor : undefined;

	if (attachChain) {
		if (target.source !== "async") {
			return {
				content: [
					{
						type: "text",
						text: "Attaching a running subagent as a chain root is currently available for async runs only.",
					},
				],
				isError: true,
				details: { mode: "management", results: [] },
			};
		}
		if (!isAsyncAvailable()) {
			return {
				content: [
					{
						type: "text",
						text: "Async mode requires upstream jiti for TypeScript execution but it could not be found. Ensure the pi-subagents package dependencies are installed.",
					},
				],
				isError: true,
				details: { mode: "chain", results: [] },
			};
		}
		const runId = randomUUID().slice(0, 8);
		const artifactConfig: ArtifactConfig = { ...DEFAULT_ARTIFACT_CONFIG, enabled: input.params.artifacts !== false };
		const availableModels = input.ctx.modelRegistry.getAvailable().map(toModelInfo);
		const contextPolicy = resolveExplicitContextPolicy(input.params);
		const workflowTask = (input.params.task ?? followUp) || undefined;
		const goal = resolveAsyncEventGoal(workflowTask, attachChain);
		const chain = wrapChainTasksForFork(attachChain, contextPolicy);
		const normalized = normalizeSkillInput(input.params.skill);
		const result = executeAsyncChain(runId, {
			chain,
			task: workflowTask,
			goal,
			attachRoot: {
				runId: target.runId,
				asyncDir: target.asyncDir ?? path.join(ASYNC_DIR, target.runId),
				resultPath: resolveAsyncRootResultPath(RESULTS_DIR, target.runId),
				index: target.index,
				agent: target.agent,
				label: `Attached ${target.runId}`,
			},
			ctx: {
				pi: input.deps.pi,
				cwd: input.requestCwd,
				currentSessionId: input.deps.state.currentSessionId,
				parentSessionId: input.ctx.sessionManager.getSessionId() ?? undefined,
				currentModelProvider: input.ctx.model?.provider,
				currentModel: input.ctx.model,
				modelScope,
			},
			availableModels,
			cwd: effectiveCwd,
			maxOutput: input.params.maxOutput,
			artifactsDir: getArtifactsDir(parentSessionFile),
			artifactConfig,
			sessionRoot: input.deps.getSubagentSessionRoot(parentSessionFile),
			chainSkills: normalized === false ? [] : (normalized ?? []),
			dynamicFanoutMaxItems: input.deps.config.chain?.dynamicFanout?.maxItems,
			maxSubagentDepth: resolveCurrentMaxSubagentDepth(input.deps.config.maxSubagentDepth),
			waitToolEnabled: input.deps.waitToolEnabled,
			worktreeSetupHook: input.deps.config.worktreeSetupHook,
			worktreeSetupHookTimeoutMs: input.deps.config.worktreeSetupHookTimeoutMs,
			worktreeBaseDir: input.deps.config.worktreeBaseDir,
			controlConfig: resolveControlConfig(input.deps.config.control, input.params.control),
			communicationEnabled: intercomBridge.communicationEnabled,
			controlIntercomTarget: intercomBridge.active ? intercomBridge.orchestratorTarget : undefined,
			childIntercomTarget: intercomBridge.active
				? (agent, index) => resolveSubagentIntercomTarget(runId, agent, index)
				: undefined,
			globalConcurrencyLimit: input.deps.config.globalConcurrencyLimit,
		});
		if (result.isError) return result;
		const attachedId = result.details.asyncId ?? runId;
		const lines = [
			`Attached async subagent ${target.runId} as the first step of a new chain.`,
			`Chain run: ${attachedId}`,
			`Root: ${target.agent} (step ${target.index + 1})`,
			result.details.asyncDir ? `Async dir: ${result.details.asyncDir}` : undefined,
			`Status if needed: subagent({ action: "status", id: "${attachedId}" })`,
		].filter((line): line is string => Boolean(line));
		return {
			content: [{ type: "text", text: formatAsyncStartedMessage(lines.join("\n")) }],
			details: result.details,
		};
	}

	const runId = randomUUID().slice(0, 8);
	const artifactConfig: ArtifactConfig = recoveryDescriptor?.artifactConfig ?? {
		...DEFAULT_ARTIFACT_CONFIG,
		enabled: input.params.artifacts !== false,
	};
	// The revived run writes new files, so they go to the current place even when the old run kept its
	// artifacts in the project's `.pi-subagents/`; status still reads the old run's stored paths.
	const artifactsDir = getArtifactsDir(parentSessionFile);
	const availableModels = input.ctx.modelRegistry.getAvailable().map(toModelInfo);
	let restoredAcceptance: ReturnType<typeof restorePersistedAcceptance> | undefined;
	if (recoveryDescriptor?.acceptance !== undefined && input.params.acceptance === undefined) {
		try {
			restoredAcceptance = restorePersistedAcceptance(
				recoveryDescriptor.acceptance,
				"recoveryDescriptor.acceptance",
			);
		} catch (error) {
			return {
				content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }],
				isError: true,
				details: { mode: "management", results: [] },
			};
		}
	}
	// Resolve passed budgets like a fresh launch does, so the child gets its grace turn. executeAsyncSingle
	// validates toolBudget itself; resolving it here gives it the resolved type it declares.
	const resumeTurnBudget = resolveTurnBudgetConfig(input.params.turnBudget);
	if (resumeTurnBudget.error)
		return {
			content: [{ type: "text", text: resumeTurnBudget.error }],
			isError: true,
			details: { mode: "management", results: [] },
		};
	const resumeToolBudget = resolveToolBudget(input.params.toolBudget, "toolBudget");
	if (resumeToolBudget.error)
		return {
			content: [{ type: "text", text: resumeToolBudget.error }],
			isError: true,
			details: { mode: "management", results: [] },
		};
	// A revive without budgets keeps what the run has left of its recorded ones, as steer recovery
	// does. The deadline is not carried over: an old run's deadline has passed and must not block it.
	let recordedLimits: ReturnType<typeof remainingSteeringRecoveryLimits> = {};
	if (recoveryDescriptor && (!resumeTurnBudget.turnBudget || !resumeToolBudget.toolBudget)) {
		try {
			recordedLimits = remainingSteeringRecoveryLimits(
				{
					initialTurnBudget: recoveryDescriptor.initialTurnBudget,
					initialToolBudget: recoveryDescriptor.initialToolBudget,
				},
				(target.source === "async" && target.asyncDir ? readStatus(target.asyncDir) : null) ?? {},
			);
		} catch (error) {
			return {
				content: [
					{
						type: "text",
						text: `Cannot revive ${target.runId}: ${error instanceof Error ? error.message : String(error)}`,
					},
				],
				isError: true,
				details: { mode: "management", results: [] },
			};
		}
	}
	const reviveTurnBudget = resumeTurnBudget.turnBudget ?? recordedLimits.turnBudget;
	const reviveToolBudget = resumeToolBudget.toolBudget ?? recordedLimits.toolBudget;
	let recoverySpec: ChildSpec;
	try {
		const recoverySelection = recoveryDescriptor?.modelSelection ?? target.modelSelection;
		const recoveryIsExplicitModel = recoverySelection?.kind === "model";
		recoverySpec = normalizeChildSpec(
			{
				task: buildRevivedAsyncTask(target, followUp),
				description: recoveryDescriptor?.description ?? target.description ?? target.agent,
				permissions: recoveryDescriptor?.permissions ?? target.permissions ?? "read-only",
				model: recoveryIsExplicitModel
					? (recoverySelection.model ?? recoveryDescriptor?.model ?? target.model)
					: undefined,
				tier: recoveryIsExplicitModel
					? undefined
					: (input.params.tier ?? recoverySelection?.tier ?? recoveryDescriptor?.tier),
				thinking: recoveryIsExplicitModel ? (recoveryDescriptor?.thinking ?? target.thinking) : undefined,
				modelSelection: recoverySelection,
				skill: recoveryDescriptor?.skills,
				cwd: effectiveCwd,
				output: recoveryDescriptor?.outputPath,
				outputMode: recoveryDescriptor?.outputMode,
				acceptance: input.params.acceptance,
				toolBudget: recoveryDescriptor?.initialToolBudget,
			},
			{
				parentMode: snapshotParentPermissionMode(input.ctx.sessionManager.getSessionId() ?? undefined),
				runId,
				index: 0,
				childId: recoveryDescriptor?.childId ?? target.childId ?? `${runId}-0`,
				resolvedModelIsRuntime: !recoveryIsExplicitModel && Boolean(recoveryDescriptor?.model ?? target.model),
			},
		);
	} catch (error) {
		return {
			content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }],
			isError: true,
			details: { mode: "management", results: [] },
		};
	}
	const result = executeAsyncSingle(runId, {
		spec: recoverySpec,
		completionTask: followUp,
		goal: followUp,
		ctx: {
			pi: input.deps.pi,
			cwd: input.requestCwd,
			currentSessionId: input.deps.state.currentSessionId,
			parentSessionId: input.ctx.sessionManager.getSessionId() ?? undefined,
			currentModelProvider: input.ctx.model?.provider,
			currentModel: input.ctx.model,
			modelScope,
		},
		cwd: effectiveCwd,
		maxOutput: input.params.maxOutput ?? recoveryDescriptor?.maxOutput,
		artifactsDir,
		artifactConfig,
		sessionRoot: input.deps.getSubagentSessionRoot(parentSessionFile),
		...(recoveryDescriptor?.sessionDir ? { sessionDir: recoveryDescriptor.sessionDir } : {}),
		sessionFile: target.sessionFile,
		revivalLease: {
			// Non-null: without attachChain, resolveResumeTarget required a session file.
			sessionFile: target.sessionFile!,
			runId,
			sourceRunId: target.runId,
			...(input.deps.state.currentSessionId ? { parentSessionId: input.deps.state.currentSessionId } : {}),
		},
		modelOverride: recoveryDescriptor?.model ?? target.model,
		thinkingOverride: recoveryDescriptor?.thinking ?? target.thinking,
		outputBaseDir: resolveSingleRunOutputBaseDir(input.deps, artifactsDir, runId),
		maxSubagentDepth:
			recoveryDescriptor?.maxSubagentDepth ?? resolveCurrentMaxSubagentDepth(input.deps.config.maxSubagentDepth),
		waitToolEnabled: input.deps.waitToolEnabled,
		worktreeSetupHook: input.deps.config.worktreeSetupHook,
		worktreeSetupHookTimeoutMs: input.deps.config.worktreeSetupHookTimeoutMs,
		worktreeBaseDir: input.deps.config.worktreeBaseDir,
		controlConfig:
			recoveryDescriptor?.controlConfig ?? resolveControlConfig(input.deps.config.control, input.params.control),
		communicationEnabled: intercomBridge.communicationEnabled,
		controlIntercomTarget: intercomBridge.active ? intercomBridge.orchestratorTarget : undefined,
		childIntercomTarget: intercomBridge.active
			? (agent, index) => resolveSubagentIntercomTarget(runId, agent, index)
			: undefined,
		availableModels,
		output: recoveryDescriptor?.outputPath,
		outputMode: recoveryDescriptor?.outputMode,
		...(recoveryDescriptor?.skills ? { skills: [...recoveryDescriptor.skills] } : {}),
		...(restoredAcceptance ? { restoredAcceptance } : {}),
		...(input.params.timeoutMs !== undefined ? { timeoutMs: input.params.timeoutMs } : {}),
		...(input.absoluteDeadlineAt !== undefined ? { absoluteDeadlineAt: input.absoluteDeadlineAt } : {}),
		...(reviveTurnBudget ? { turnBudget: reviveTurnBudget } : {}),
		...(reviveToolBudget ? { toolBudget: reviveToolBudget } : {}),
	});
	if (result.isError) return result;

	const revivedId = result.details.asyncId ?? runId;
	const revivedTarget = intercomBridge.active ? resolveSubagentIntercomTarget(revivedId, target.agent, 0) : undefined;
	const sourceLabel = target.source;
	const lines = [
		`Revived ${sourceLabel} subagent from ${target.runId}.`,
		`Revived run: ${revivedId}`,
		`Agent: ${target.agent}`,
		`Session: ${target.sessionFile}`,
		result.details.asyncDir ? `Async dir: ${result.details.asyncDir}` : undefined,
		revivedTarget ? `Intercom target: ${revivedTarget} (if registered)` : undefined,
		`Status if needed: subagent({ action: "status", id: "${revivedId}" })`,
	].filter((line): line is string => Boolean(line));
	return { content: [{ type: "text", text: formatAsyncStartedMessage(lines.join("\n")) }], details: result.details };
}

function formatFailedSingleRunOutput(result: SingleResult, displayOutput: string): string {
	const error = result.error || "Failed";
	const output = displayOutput.trim();
	const lines = [error];
	if (output && output !== error.trim()) {
		lines.push("", "Output:", output);
	}
	if (result.artifactPaths?.outputPath) {
		lines.push("", `Output artifact: ${result.artifactPaths.outputPath}`);
	}
	return lines.join("\n");
}

function firstChainAgent(chain: MaterializedChainStep[]): string | undefined {
	const first = chain[0];
	if (!first) return undefined;
	if (isParallelStep(first)) return first.parallel[0]?.agent;
	if (isDynamicParallelStep(first)) return first.parallel.agent;
	return (first as MaterializedSequentialStep).agent;
}

function firstRawChainTask(chain: MaterializedChainStep[]): string | undefined {
	const first = chain[0];
	if (!first) return undefined;
	if (isParallelStep(first)) return first.parallel[0]?.task;
	if (isDynamicParallelStep(first)) return first.parallel.task;
	return (first as MaterializedSequentialStep).task;
}

function resolveAsyncEventGoal(
	workflowTask: string | undefined,
	rawChain: MaterializedChainStep[],
	unwrapForkFallback = false,
): string {
	if (workflowTask?.trim()) return workflowTask;
	const fallback = firstRawChainTask(rawChain) || "";
	if (!unwrapForkFallback) return fallback;
	const forkPrefix = `${DEFAULT_FORK_PREAMBLE}\n\nTask:\n`;
	return fallback.startsWith(forkPrefix) ? fallback.slice(forkPrefix.length) : fallback;
}

function runAsyncPath(data: ExecutionContextData, deps: ExecutorDeps): AgentToolResult<Details> | null {
	const {
		params,
		effectiveCwd,
		agents,
		ctx,
		sessionRoot,
		sessionFileForIndex,
		sessionFileForTask,
		thinkingOverrideForTask,
		artifactConfig,
		artifactsDir,
		effectiveAsync,
		controlConfig,
		intercomBridge,
		nestedRoute,
		contextPolicy,
	} = data;
	const hasChain = (params.chain?.length ?? 0) > 0;
	const hasTasks = (params.tasks?.length ?? 0) > 0;
	const hasSingle = !hasChain && !hasTasks && Boolean(params.agent);
	if (!effectiveAsync) return null;

	if (hasChain && params.chain) {
		const chainWorktreeTaskCwdError = buildChainWorktreeTaskCwdError(
			params.chain as MaterializedChainStep[],
			effectiveCwd,
		);
		if (chainWorktreeTaskCwdError) {
			return {
				content: [{ type: "text", text: chainWorktreeTaskCwdError }],
				isError: true,
				details: { mode: "chain" as const, results: [] },
			};
		}
	}

	if (hasTasks && params.tasks) {
		const maxParallelTasks = resolveTopLevelParallelMaxTasks(deps.config.parallel?.maxTasks);
		if (params.tasks.length > maxParallelTasks) {
			return buildParallelModeError(`Max ${maxParallelTasks} tasks`);
		}
		if (params.worktree) {
			const worktreeTaskCwdError = buildParallelWorktreeTaskCwdError(params.tasks, effectiveCwd);
			if (worktreeTaskCwdError) return buildParallelModeError(worktreeTaskCwdError);
		}
	}

	if (!isAsyncAvailable()) {
		return {
			content: [
				{
					type: "text",
					text: "Async mode requires upstream jiti for TypeScript execution but it could not be found. Ensure the pi-subagents package dependencies are installed.",
				},
			],
			isError: true,
			details: { mode: "single" as const, results: [] },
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
	const availableModels: ModelInfo[] = ctx.modelRegistry.getAvailable().map(toModelInfo);
	const currentMaxSubagentDepth = resolveCurrentMaxSubagentDepth(deps.config.maxSubagentDepth);
	const currentProvider = ctx.model?.provider;
	const controlIntercomTarget = intercomBridge.active ? intercomBridge.orchestratorTarget : undefined;
	const childIntercomTarget = intercomBridge.active
		? (agent: string, index: number) => resolveSubagentIntercomTarget(id, agent, index)
		: undefined;

	if (hasTasks && params.tasks) {
		const skillOverrides = params.tasks.map((task) => normalizeSkillInput(task.skill));
		const parallelTasks = params.tasks.map((task, index) => ({
			agent: task.agent,
			task: shouldForkAgent(contextPolicy, task.agent) ? wrapForkTask(task.task) : task.task,
			description: task.description,
			permissions: task.permissions,
			cwd: task.cwd,
			model: task.model,
			tier: task.tier,
			thinking: task.thinking,
			...(skillOverrides[index] !== undefined ? { skill: skillOverrides[index] } : {}),
			...(task.output !== undefined && task.output !== true ? { output: task.output } : {}),
			...(task.outputMode !== undefined ? { outputMode: task.outputMode } : {}),
			...(task.reads !== undefined && task.reads !== true ? { reads: task.reads } : {}),
			...(task.progress !== undefined ? { progress: task.progress } : {}),
			...(task.toolBudget !== undefined ? { toolBudget: task.toolBudget } : {}),
			...(task.acceptance !== undefined ? { acceptance: task.acceptance } : {}),
		}));
		return executeAsyncChain(id, {
			chain: [
				{
					parallel: parallelTasks,
					concurrency: resolveTopLevelParallelConcurrency(params.concurrency, deps.config.parallel?.concurrency),
					worktree: params.worktree,
				},
			],
			resultMode: "parallel",
			communicationEnabled: intercomBridge.communicationEnabled,
			goal: params.tasks[0]?.task ?? "",
			ctx: asyncCtx,
			availableModels,
			cwd: effectiveCwd,
			maxOutput: params.maxOutput,
			artifactsDir: artifactConfig.enabled ? artifactsDir : undefined,
			artifactConfig,
			sessionRoot,
			chainSkills: [],
			sessionFilesByFlatIndex: params.tasks.map((task, index) => sessionFileForTask(task.agent, index, task.model)),
			thinkingOverridesByFlatIndex: params.tasks.map((task, index) =>
				thinkingOverrideForTask(task.agent, index, task.model),
			),
			maxSubagentDepth: currentMaxSubagentDepth,
			waitToolEnabled: deps.waitToolEnabled,
			worktreeSetupHook: deps.config.worktreeSetupHook,
			worktreeSetupHookTimeoutMs: deps.config.worktreeSetupHookTimeoutMs,
			worktreeBaseDir: deps.config.worktreeBaseDir,
			controlConfig,
			controlIntercomTarget,
			childIntercomTarget,
			nestedRoute,
			timeoutMs: data.timeoutMs,
			turnBudget: data.turnBudget,
			toolBudget: data.toolBudget,
			configToolBudget: data.configToolBudget,
			globalConcurrencyLimit: deps.config.globalConcurrencyLimit,
		});
	}

	if (hasChain && params.chain) {
		const normalized = normalizeSkillInput(params.skill);
		const chainSkills = normalized === false ? [] : (normalized ?? []);
		const rawChain = params.chain as MaterializedChainStep[];
		const chain = wrapChainTasksForFork(rawChain, contextPolicy);
		return executeAsyncChain(id, {
			chain,
			task: params.task,
			goal: resolveAsyncEventGoal(params.task, rawChain),
			communicationEnabled: intercomBridge.communicationEnabled,
			ctx: asyncCtx,
			availableModels,
			cwd: effectiveCwd,
			maxOutput: params.maxOutput,
			artifactsDir: artifactConfig.enabled ? artifactsDir : undefined,
			artifactConfig,
			sessionRoot,
			chainSkills,
			sessionFilesByFlatIndex: collectChainSessionFiles(
				chain,
				sessionFileForTask,
				deps.config.chain?.dynamicFanout?.maxItems,
			),
			thinkingOverridesByFlatIndex: collectChainThinkingOverrides(
				chain,
				thinkingOverrideForTask,
				deps.config.chain?.dynamicFanout?.maxItems,
			),
			dynamicFanoutMaxItems: deps.config.chain?.dynamicFanout?.maxItems,
			maxSubagentDepth: currentMaxSubagentDepth,
			waitToolEnabled: deps.waitToolEnabled,
			worktreeSetupHook: deps.config.worktreeSetupHook,
			worktreeSetupHookTimeoutMs: deps.config.worktreeSetupHookTimeoutMs,
			worktreeBaseDir: deps.config.worktreeBaseDir,
			controlConfig,
			controlIntercomTarget,
			childIntercomTarget,
			nestedRoute,
			timeoutMs: data.timeoutMs,
			turnBudget: data.turnBudget,
			toolBudget: data.toolBudget,
			configToolBudget: data.configToolBudget,
			globalConcurrencyLimit: deps.config.globalConcurrencyLimit,
		});
	}

	if (hasSingle) {
		const a = agents.find((x) => x.name === params.agent);
		if (!a) {
			return {
				content: [{ type: "text", text: `Unknown agent: ${params.agent}` }],
				isError: true,
				details: { mode: "single" as const, results: [] },
			};
		}
		const rawOutput = params.output !== undefined ? params.output : a.output;
		const effectiveOutput = normalizeSingleOutputOverride(rawOutput, a.output);
		const effectiveOutputMode = params.outputMode ?? "inline";
		const normalizedSkills = normalizeSkillInput(params.skill);
		const skills = normalizedSkills === false ? [] : normalizedSkills;
		const maxSubagentDepth = resolveChildMaxSubagentDepth(currentMaxSubagentDepth, a.maxSubagentDepth);
		const modelSelection = captureModelSelection({ model: params.model, tier: params.tier });
		const modelOverride = resolveExecutableChildModel({
			modelSelection,
			model: params.model,
			tier: params.tier,
			thinking: params.thinking,
			availableModels,
			preferredProvider: currentProvider,
		});
		const spec = normalizeChildSpec(
			{
				task: shouldForkAgent(contextPolicy, params.agent!) ? wrapForkTask(params.task ?? "") : (params.task ?? ""),
				description: params.description,
				permissions: params.permissions,
				model: params.model,
				tier: params.tier,
				thinking: params.thinking,
				modelSelection,
				skill: params.skill,
				cwd: effectiveCwd,
				output: effectiveOutput,
				outputMode: effectiveOutputMode,
				acceptance: params.acceptance,
				toolBudget: params.toolBudget,
			},
			{
				parentMode: snapshotParentPermissionMode(ctx.sessionManager.getSessionId() ?? undefined),
				runId: id,
				index: 0,
				childId: params.agent,
			},
		);
		return executeAsyncSingle(id, {
			spec,
			goal: params.task ?? "",
			ctx: asyncCtx,
			availableModels,
			cwd: effectiveCwd,
			maxOutput: params.maxOutput,
			artifactsDir: artifactConfig.enabled ? artifactsDir : undefined,
			artifactConfig,
			sessionRoot,
			sessionFile: sessionFileForTask(params.agent!, 0, modelOverride),
			skills,
			output: effectiveOutput,
			outputMode: effectiveOutputMode,
			outputBaseDir: resolveSingleRunOutputBaseDir(deps, artifactsDir, id),
			modelOverride,
			thinkingOverride: thinkingOverrideForTask(params.agent!, 0, modelOverride),
			maxSubagentDepth,
			waitToolEnabled: deps.waitToolEnabled,
			worktreeSetupHook: deps.config.worktreeSetupHook,
			worktreeSetupHookTimeoutMs: deps.config.worktreeSetupHookTimeoutMs,
			worktreeBaseDir: deps.config.worktreeBaseDir,
			controlConfig,
			communicationEnabled: intercomBridge.communicationEnabled,
			controlIntercomTarget,
			childIntercomTarget: childIntercomTarget ? (agent, index) => childIntercomTarget(agent, index) : undefined,
			nestedRoute,
			acceptance: params.acceptance,
			timeoutMs: data.timeoutMs,
			turnBudget: data.turnBudget,
			toolBudget: data.toolBudget,
			configToolBudget: data.configToolBudget,
		});
	}

	return null;
}

async function runChainPath(data: ExecutionContextData, deps: ExecutorDeps): Promise<AgentToolResult<Details>> {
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
		artifactsDir,
		artifactConfig,
		onUpdate,
		sessionRoot,
		controlConfig,
		contextPolicy,
	} = data;
	const onControlEvent = createForegroundControlNotifier(data, deps);
	const childIntercomTarget = data.intercomBridge.active ? resolveSubagentIntercomTarget : undefined;
	const foregroundControl = deps.state.foregroundControls.get(runId);
	const normalized = normalizeSkillInput(params.skill);
	const chainSkills = normalized === false ? [] : (normalized ?? []);
	const chain = wrapChainTasksForFork(params.chain as MaterializedChainStep[], contextPolicy);
	const currentMaxSubagentDepth = resolveCurrentMaxSubagentDepth(deps.config.maxSubagentDepth);
	// The chain writes its files under chainDir, so read-only chains keep lunR's own run directory.
	if (
		params.chainDir &&
		snapshotParentPermissionMode(ctx.sessionManager.getSessionId() ?? undefined) === "read-only"
	) {
		return {
			content: [
				{
					type: "text",
					text: `Read-only mode cannot put a chain's files in ${params.chainDir}. Leave chainDir unset.`,
				},
			],
			isError: true,
			details: { mode: "chain", results: [] },
		};
	}
	const chainResult = await executeChain({
		chain,
		task: params.task,
		agents,
		ctx,
		modelScope: data.modelScope,
		intercomEvents: deps.pi.events,
		signal,
		runId,
		cwd: effectiveCwd,
		sessionDirForIndex,
		sessionFileForIndex,
		sessionFileForTask,
		thinkingOverrideForTask,
		artifactsDir,
		artifactConfig,
		includeProgress: params.includeProgress,
		clarify: params.clarify,
		onUpdate,
		onControlEvent,
		controlConfig,
		childIntercomTarget: childIntercomTarget ? (agent, index) => childIntercomTarget(runId, agent, index) : undefined,
		orchestratorIntercomTarget: data.intercomBridge.active ? data.intercomBridge.orchestratorTarget : undefined,
		communicationEnabled: data.intercomBridge.communicationEnabled,
		foregroundControl,
		nestedRoute: foregroundControl?.nestedRoute,
		chainSkills,
		chainDir: params.chainDir ?? defaultChainRunsDir(artifactsDir),
		dynamicFanoutMaxItems: deps.config.chain?.dynamicFanout?.maxItems,
		maxSubagentDepth: currentMaxSubagentDepth,
		worktreeSetupHook: deps.config.worktreeSetupHook,
		worktreeSetupHookTimeoutMs: deps.config.worktreeSetupHookTimeoutMs,
		worktreeBaseDir: deps.config.worktreeBaseDir,
		timeoutMs: data.timeoutMs,
		deadlineAt: data.deadlineAt,
		turnBudget: data.turnBudget,
		onDetachedExit: (index, result) =>
			updateRememberedForegroundChild(deps.state, {
				runId,
				mode: "chain",
				cwd: effectiveCwd,
				sessionId: data.parentSessionId,
				index,
				result,
				events: deps.pi.events,
			}),
		toolBudget: data.toolBudget,
		configToolBudget: data.configToolBudget,
		globalConcurrencyLimit: deps.config.globalConcurrencyLimit,
	});

	if (chainResult.requestedAsync) {
		if (!isAsyncAvailable()) {
			return {
				content: [
					{
						type: "text",
						text: "Background mode requires upstream jiti for TypeScript execution but it could not be found. Ensure the pi-subagents package dependencies are installed.",
					},
				],
				isError: true,
				details: { mode: "chain" as const, results: [] },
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
		const rawAsyncChain = chainResult.requestedAsync.chain;
		const asyncChain = wrapChainTasksForFork(rawAsyncChain, contextPolicy);
		const firstAgent = firstChainAgent(rawAsyncChain);
		return executeAsyncChain(id, {
			chain: asyncChain,
			task: params.task,
			goal: resolveAsyncEventGoal(
				params.task,
				rawAsyncChain,
				firstAgent ? shouldForkAgent(contextPolicy, firstAgent) : false,
			),
			ctx: asyncCtx,
			availableModels: ctx.modelRegistry.getAvailable().map(toModelInfo),
			cwd: effectiveCwd,
			maxOutput: params.maxOutput,
			artifactsDir: artifactConfig.enabled ? artifactsDir : undefined,
			artifactConfig,
			sessionRoot,
			chainSkills: chainResult.requestedAsync.chainSkills,
			sessionFilesByFlatIndex: collectChainSessionFiles(
				asyncChain,
				sessionFileForTask,
				deps.config.chain?.dynamicFanout?.maxItems,
			),
			thinkingOverridesByFlatIndex: collectChainThinkingOverrides(
				asyncChain,
				thinkingOverrideForTask,
				deps.config.chain?.dynamicFanout?.maxItems,
			),
			dynamicFanoutMaxItems: deps.config.chain?.dynamicFanout?.maxItems,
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
			communicationEnabled: data.intercomBridge.communicationEnabled,
			nestedRoute: data.nestedRoute,
			timeoutMs: data.timeoutMs,
			turnBudget: data.turnBudget,
			toolBudget: data.toolBudget,
			configToolBudget: data.configToolBudget,
			globalConcurrencyLimit: deps.config.globalConcurrencyLimit,
		});
	}

	const rawChainDetails = chainResult.details ? { ...chainResult.details, runId } : undefined;
	if (foregroundControl && rawChainDetails) {
		updateForegroundNestedProjection(foregroundControl);
		attachRootChildrenToSteps(runId, rawChainDetails.results, foregroundControl.nestedChildren);
		rawChainDetails.totalCost = sumResultsCost(rawChainDetails.results);
	}
	const chainDetails = rawChainDetails ? compactForegroundDetails(rawChainDetails) : undefined;
	if (chainDetails)
		rememberForegroundRun(deps.state, {
			runId,
			mode: "chain",
			cwd: effectiveCwd,
			sessionId: data.parentSessionId,
			results: chainDetails.results,
		});
	// An error result keeps its own text: the receipt would report the chain as completed.
	const intercomReceipt =
		!chainResult.isError &&
		chainDetails &&
		!chainDetails.results.some((result) => result.interrupted || result.detached)
			? await maybeBuildForegroundIntercomReceipt({
					pi: deps.pi,
					intercomBridge: data.intercomBridge,
					runId,
					mode: "chain",
					details: chainDetails,
					...(foregroundControl?.nestedChildren?.length
						? { nestedChildren: foregroundControl.nestedChildren }
						: {}),
				})
			: null;
	if (intercomReceipt) {
		return {
			...chainResult,
			content: [{ type: "text", text: intercomReceipt.text }],
			details: intercomReceipt.details,
		};
	}

	return chainDetails ? { ...chainResult, details: chainDetails } : chainResult;
}

/** A sync chain without `chainDir` works in `chain-runs/` of the private artifacts dir, like the run's other files. */
function defaultChainRunsDir(artifactsDir: string): string {
	ensureArtifactsDir(artifactsDir);
	return path.join(artifactsDir, "chain-runs");
}

function resolveSingleRunOutputBaseDir(deps: ExecutorDeps, artifactsDir: string, runId: string): string {
	return deps.config.singleRunOutputBaseDir
		? path.resolve(deps.expandTilde(deps.config.singleRunOutputBaseDir))
		: path.join(artifactsDir, "outputs", runId);
}

function buildChainWorktreeTaskCwdError(chain: MaterializedChainStep[], sharedCwd: string): string | undefined {
	for (let stepIndex = 0; stepIndex < chain.length; stepIndex++) {
		const step = chain[stepIndex]!;
		if (!isParallelStep(step) || !step.worktree) continue;
		const stepCwd = resolveChildCwd(sharedCwd, step.cwd);
		const conflict = findWorktreeTaskCwdConflict(step.parallel, stepCwd);
		if (!conflict) continue;
		const detail = formatWorktreeTaskCwdConflict(conflict, stepCwd);
		return `parallel chain step ${stepIndex + 1}: ${detail}`;
	}
	return undefined;
}

async function runSinglePath(data: ExecutionContextData, deps: ExecutorDeps): Promise<AgentToolResult<Details>> {
	const {
		params,
		effectiveCwd,
		agents,
		ctx,
		signal,
		runId,
		sessionDirForIndex,
		sessionFileForTask,
		thinkingOverrideForTask,
		artifactConfig,
		artifactsDir,
		onUpdate,
		sessionRoot,
		controlConfig,
		contextPolicy,
	} = data;
	const onControlEvent = createForegroundControlNotifier(data, deps);
	let spec: ChildSpec;
	try {
		spec = normalizeChildSpec(
			{
				task: params.task,
				description: params.description,
				permissions: params.permissions,
				model: params.model,
				tier: params.tier,
				thinking: params.thinking,
				skill: params.skill,
				cwd: effectiveCwd,
				output: params.output,
				outputMode: params.outputMode,
				acceptance: params.acceptance,
				toolBudget: params.toolBudget,
			},
			{ parentMode: snapshotParentPermissionMode(ctx.sessionManager.getSessionId() ?? undefined), runId, index: 0 },
		);
	} catch (error) {
		return {
			content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }],
			isError: true,
			details: { mode: "single", results: [] },
		};
	}
	const childIntercomTarget = data.intercomBridge.active
		? resolveSubagentIntercomTarget(runId, spec.childId, 0)
		: undefined;
	const allProgress: AgentProgress[] = [];
	const allArtifactPaths: ArtifactPaths[] = [];
	const agentConfig: ChildRuntimeConfig = {
		name: spec.childId,
		description: spec.description,
		model: spec.model,
		output: typeof spec.output === "string" ? spec.output : undefined,
		toolBudget: spec.toolBudget,
		skills: spec.skill === false ? [] : undefined,
		systemPrompt: "",
		systemPromptMode: "append" as const,
		inheritProjectContext: true,
		inheritSkills: false,
	};
	const effectiveToolBudget = resolveEffectiveToolBudget({
		runBudget: data.toolBudget,
		agentBudget: spec.toolBudget,
		configBudget: data.configToolBudget,
	});
	if (effectiveToolBudget.error) return toExecutionErrorResult(params, new Error(effectiveToolBudget.error));

	const currentProvider = ctx.model?.provider;
	const availableModels: ModelInfo[] = ctx.modelRegistry.getAvailable().map(toModelInfo);
	let task = params.task ?? "";
	const modelSelection = captureModelSelection({ model: params.model, tier: params.tier });
	let modelOverride: string | undefined = resolveExecutableChildModel({
		modelSelection,
		model: params.model,
		tier: params.tier,
		thinking: params.thinking,
		availableModels,
		preferredProvider: currentProvider,
	});
	let skillOverride: string[] | false | undefined = normalizeSkillInput(params.skill);
	const rawOutput = params.output !== undefined ? params.output : agentConfig.output;
	let effectiveOutput = normalizeSingleOutputOverride(rawOutput, agentConfig.output);
	const effectiveOutputMode = params.outputMode ?? "inline";
	const currentMaxSubagentDepth = resolveCurrentMaxSubagentDepth(deps.config.maxSubagentDepth);
	const maxSubagentDepth = resolveChildMaxSubagentDepth(currentMaxSubagentDepth, agentConfig.maxSubagentDepth);

	if (params.clarify === true && ctx.hasUI) {
		const behavior = resolveStepBehavior({ output: effectiveOutput, skills: skillOverride });
		const availableSkills = discoverAvailableSkills(effectiveCwd);

		const result = await ctx.ui.custom<ChainClarifyResult>(
			(tui, theme, _kb, done) =>
				new ChainClarifyComponent(
					tui,
					theme,
					[agentConfig],
					[task],
					task,
					undefined,
					[behavior],
					availableModels,
					currentProvider,
					availableSkills,
					done,
					"single",
				),
			{ overlay: true, overlayOptions: { anchor: "center", width: 84, maxHeight: "80%" } },
		);

		if (!result || !result.confirmed) {
			return { content: [{ type: "text", text: "Cancelled" }], details: { mode: "single", results: [] } };
		}

		task = result.templates[0]!;
		const override = result.behaviorOverrides[0];
		if (override?.output !== undefined)
			effectiveOutput = normalizeSingleOutputOverride(override.output, agentConfig.output);
		if (override?.skills !== undefined) skillOverride = override.skills;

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
					details: { mode: "single" as const, results: [] },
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
			return executeAsyncSingle(id, {
				spec: { ...spec, task: shouldForkAgent(contextPolicy, params.agent!) ? wrapForkTask(task) : task },
				communicationEnabled: data.intercomBridge.communicationEnabled,
				goal: task,
				ctx: asyncCtx,
				availableModels,
				cwd: effectiveCwd,
				maxOutput: params.maxOutput,
				artifactsDir: artifactConfig.enabled ? artifactsDir : undefined,
				artifactConfig,
				sessionRoot,
				sessionFile: sessionFileForTask(spec.childId, 0, modelOverride),
				skills: skillOverride === false ? [] : skillOverride,
				output: effectiveOutput,
				outputMode: effectiveOutputMode,
				outputBaseDir: resolveSingleRunOutputBaseDir(deps, artifactsDir, id),
				modelOverride,
				thinkingOverride: thinkingOverrideForTask(params.agent!, 0, modelOverride),
				maxSubagentDepth,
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
				toolBudget: effectiveToolBudget.toolBudget,
			});
		}
	}

	if (shouldForkAgent(contextPolicy, params.agent!)) {
		task = wrapForkTask(task);
	}
	const cleanTask = task;
	const outputPath = resolveSingleOutputPath(
		effectiveOutput,
		ctx.cwd,
		effectiveCwd,
		resolveSingleRunOutputBaseDir(deps, artifactsDir, runId),
	);
	const validationError =
		validateFileOnlyOutputMode(effectiveOutputMode, outputPath, `Single run (${params.agent})`) ??
		outputTargetError(outputPath, ctx.cwd) ??
		readOnlyOutputError(
			outputPath,
			path.join(artifactsDir, "outputs", runId),
			ctx.sessionManager.getSessionId() ?? undefined,
		);
	if (validationError) {
		return {
			content: [{ type: "text", text: validationError }],
			isError: true,
			details: { mode: "single", results: [] },
		};
	}
	task = injectSingleOutputInstruction(task, outputPath, agentConfig);

	let effectiveSkills: string[] | undefined;
	if (skillOverride === false) {
		effectiveSkills = [];
	} else {
		effectiveSkills = skillOverride;
	}
	const interruptController = new AbortController();
	const foregroundControl = deps.state.foregroundControls.get(runId);
	if (foregroundControl) {
		foregroundControl.currentAgent = params.description || params.agent;
		foregroundControl.currentChildId = params.agent;
		foregroundControl.currentIndex = 0;
		foregroundControl.currentActivityState = undefined;
		foregroundControl.updatedAt = Date.now();
		foregroundControl.interrupt = () => {
			if (interruptController.signal.aborted) return false;
			interruptController.abort();
			foregroundControl.currentActivityState = undefined;
			foregroundControl.updatedAt = Date.now();
			return true;
		};
	}

	const forwardSingleUpdate = onUpdate
		? (update: AgentToolResult<Details>) => {
				if (foregroundControl) {
					const firstProgress = update.details?.progress?.[0];
					foregroundControl.currentAgent = params.description || params.agent;
					foregroundControl.currentChildId = params.agent;
					foregroundControl.currentIndex = firstProgress?.index ?? 0;
					foregroundControl.currentActivityState = firstProgress?.activityState;
					foregroundControl.lastActivityAt = firstProgress?.lastActivityAt;
					foregroundControl.currentTool = firstProgress?.currentTool;
					foregroundControl.currentToolStartedAt = firstProgress?.currentToolStartedAt;
					foregroundControl.currentPath = firstProgress?.currentPath;
					foregroundControl.turnCount = firstProgress?.turnCount;
					foregroundControl.tokens = firstProgress?.tokens;
					foregroundControl.toolCount = firstProgress?.toolCount;
					foregroundControl.updatedAt = Date.now();
				}
				onUpdate(update);
			}
		: undefined;

	const deadlineAt = data.deadlineAt ?? (data.timeoutMs !== undefined ? Date.now() + data.timeoutMs : undefined);
	const r = await runSync(
		ctx.cwd,
		{ ...spec, task },
		{
			parentSessionId: ctx.sessionManager.getSessionId() ?? undefined,
			cwd: effectiveCwd,
			signal,
			interruptSignal: interruptController.signal,
			allowIntercomDetach: data.intercomBridge.active,
			intercomEvents: deps.pi.events,
			runId,
			sessionDir: sessionDirForIndex(0),
			sessionFile: sessionFileForTask(spec.childId, 0, modelOverride),
			artifactsDir: artifactConfig.enabled ? artifactsDir : undefined,
			artifactConfig,
			maxOutput: params.maxOutput,
			outputPath,
			outputMode: effectiveOutputMode,
			maxSubagentDepth,
			waitToolEnabled: deps.waitToolEnabled,
			onUpdate: forwardSingleUpdate,
			controlConfig,
			onControlEvent,
			intercomSessionName: childIntercomTarget,
			orchestratorIntercomTarget: data.intercomBridge.active ? data.intercomBridge.orchestratorTarget : undefined,
			communicationEnabled: data.intercomBridge.communicationEnabled,
			nestedRoute: foregroundControl?.nestedRoute,
			index: 0,
			modelOverride,
			thinkingOverride: thinkingOverrideForTask(params.agent!, 0, modelOverride),
			availableModels,
			preferredModelProvider: currentProvider,
			modelScope: data.modelScope,
			skills: effectiveSkills,
			acceptance: params.acceptance,
			acceptanceContext: { mode: "single" },
			onDetachedExit: (result) =>
				updateRememberedForegroundChild(deps.state, {
					runId,
					mode: "single",
					cwd: effectiveCwd,
					sessionId: data.parentSessionId,
					index: 0,
					result,
					events: deps.pi.events,
				}),
			timeoutMs: data.timeoutMs,
			deadlineAt,
			turnBudget: data.turnBudget,
			toolBudget: effectiveToolBudget.toolBudget,
		},
	);
	if (foregroundControl?.currentIndex === 0) {
		foregroundControl.interrupt = undefined;
		foregroundControl.currentActivityState = r.progress?.activityState;
		foregroundControl.lastActivityAt = r.progress?.lastActivityAt;
		foregroundControl.currentTool = r.progress?.currentTool;
		foregroundControl.currentToolStartedAt = r.progress?.currentToolStartedAt;
		foregroundControl.currentPath = r.progress?.currentPath;
		foregroundControl.turnCount = r.progress?.turnCount;
		foregroundControl.tokens = r.progress?.tokens;
		foregroundControl.toolCount = r.progress?.toolCount;
		foregroundControl.updatedAt = Date.now();
	}
	recordRun(params.agent!, cleanTask, r.exitCode, r.progressSummary?.durationMs ?? 0);

	if (r.progress) allProgress.push(r.progress);
	if (r.artifactPaths) allArtifactPaths.push(r.artifactPaths);

	const fullOutput = getSingleResultOutput(r);
	const finalizedOutput = finalizeSingleOutput({
		fullOutput,
		truncatedOutput: r.truncation?.text,
		outputPath,
		outputMode: r.outputMode,
		exitCode: r.exitCode,
		savedPath: r.savedOutputPath,
		outputReference: r.outputReference,
		saveError: r.outputSaveError,
	});
	if (foregroundControl) {
		updateForegroundNestedProjection(foregroundControl);
		attachRootChildrenToSteps(runId, [r], foregroundControl.nestedChildren);
	}
	const details = compactForegroundDetails({
		mode: "single",
		runId,
		results: [r],
		...(data.turnBudget ? { turnBudget: data.turnBudget } : {}),
		...(effectiveToolBudget.toolBudget ? { toolBudget: effectiveToolBudget.toolBudget } : {}),
		progress: params.includeProgress ? allProgress : undefined,
		artifacts: allArtifactPaths.length ? { dir: artifactsDir, files: allArtifactPaths } : undefined,
		truncation: r.truncation,
		totalChildUsage: sumResultsUsage([r]),
		totalCost: sumResultsCost([r]),
	});
	rememberForegroundRun(deps.state, {
		runId,
		mode: "single",
		cwd: effectiveCwd,
		sessionId: data.parentSessionId,
		results: details.results,
	});

	if (!r.detached && !r.interrupted) {
		if (foregroundControl) updateForegroundNestedProjection(foregroundControl);
		const intercomReceipt = await maybeBuildForegroundIntercomReceipt({
			pi: deps.pi,
			intercomBridge: data.intercomBridge,
			runId,
			mode: "single",
			details,
			...(foregroundControl?.nestedChildren?.length ? { nestedChildren: foregroundControl.nestedChildren } : {}),
		});
		if (intercomReceipt) {
			return {
				content: [{ type: "text", text: intercomReceipt.text }],
				details: intercomReceipt.details,
				...(r.exitCode !== 0 ? { isError: true } : {}),
			};
		}
	}

	if (r.detached) {
		return {
			content: [
				{
					type: "text",
					text: `Detached for intercom coordination: ${params.agent}. Reply to the supervisor request first, then wait with subagent_wait({ id: "${runId}" }). Use subagent({ action: "status", id: "${runId}" }) to recover the result; do not resume or launch a replacement while it remains detached.`,
				},
			],
			details,
		};
	}

	if (r.interrupted) {
		return {
			content: [
				{ type: "text", text: `Run paused after interrupt (${params.agent}). Waiting for explicit next action.` },
			],
			details,
		};
	}

	if (r.exitCode !== 0)
		return {
			content: [{ type: "text", text: formatFailedSingleRunOutput(r, finalizedOutput.displayOutput) }],
			details,
			isError: true,
		};
	return {
		content: [{ type: "text", text: finalizedOutput.displayOutput || "(no output)" }],
		details,
	};
}

function inferExecutionMode(params: SubagentParamsLike): SubagentRunMode {
	if ((params.chain?.length ?? 0) > 0) return "chain";
	if ((params.tasks?.length ?? 0) > 0) return "parallel";
	return "single";
}

function foregroundCapacityResult(
	params: SubagentParamsLike,
	inFlight: number,
	limit: number,
): AgentToolResult<Details> {
	return {
		content: [
			{
				type: "text",
				text: `Foreground subagent capacity reached (${inFlight}/${limit} running). Wait for a child to finish, combine work in ONE tasks call, or launch without async:false or clarify:true when foreground execution is unnecessary.`,
			},
		],
		isError: true,
		details: { mode: inferExecutionMode(params), results: [] },
	};
}

export function createSubagentExecutor(deps: ExecutorDeps): {
	execute: (
		id: string,
		params: SubagentParamsLike,
		signal: AbortSignal | undefined,
		onUpdate: ((r: AgentToolResult<Details>) => void) | undefined,
		ctx: ExtensionContext,
	) => Promise<AgentToolResult<Details>>;
} {
	const execute = async (
		_id: string,
		params: SubagentParamsLike,
		signal: AbortSignal | undefined,
		onUpdate: ((r: AgentToolResult<Details>) => void) | undefined,
		ctx: ExtensionContext,
	): Promise<AgentToolResult<Details>> => {
		deps.state.baseCwd = ctx.cwd;
		deps.state.foregroundRuns ??= new Map();
		deps.state.foregroundControls ??= new Map();
		deps.state.lastForegroundControlId ??= null;
		const requestParams = resolveSubagentRequestParams(params);
		const requestCwd = resolveRequestedCwd(ctx.cwd, requestParams.cwd);
		const paramsWithResolvedCwd =
			requestParams.cwd === undefined ? requestParams : { ...requestParams, cwd: requestCwd };
		const action = paramsWithResolvedCwd.action;
		if (action) {
			if ((WATCHDOG_TOOL_ACTIONS as readonly string[]).includes(action)) {
				if (deps.allowMutatingManagementActions === false && MUTATING_MANAGEMENT_ACTIONS.has(action)) {
					return {
						content: [
							{
								type: "text",
								text: `Action '${action}' is not available from child-safe subagent fanout mode.`,
							},
						],
						isError: true,
						details: { mode: "management" as const, results: [] },
					};
				}
				return handleWatchdogToolAction(action, paramsWithResolvedCwd, ctx, deps.watchdog);
			}
			if (action === "doctor") {
				let currentSessionFile: string | null = null;
				let currentSessionId = deps.state.currentSessionId;
				let sessionError: string | undefined;
				try {
					currentSessionFile = ctx.sessionManager.getSessionFile() ?? null;
					currentSessionId = ctx.sessionManager.getSessionId();
				} catch (error) {
					sessionError = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
				}
				let orchestratorTarget: string | undefined;
				try {
					orchestratorTarget = resolveIntercomSessionTarget(
						deps.pi.getSessionName(),
						ctx.sessionManager.getSessionId(),
					);
				} catch (error) {
					if (!sessionError)
						sessionError = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
				}
				return {
					content: [
						{
							type: "text",
							text: buildDoctorReport({
								cwd: requestCwd,
								config: deps.config,
								state: deps.state,
								context: paramsWithResolvedCwd.context,
								requestedSessionDir: paramsWithResolvedCwd.sessionDir,
								currentSessionFile,
								currentSessionId,
								orchestratorTarget,
								sessionError,
								expandTilde: deps.expandTilde,
							}),
						},
					],
					details: { mode: "management", results: [] },
				};
			}
			if (action === "status") {
				deps.state.currentSessionId = resolveCurrentSessionId(ctx.sessionManager);
				const targetRunId = paramsWithResolvedCwd.id ?? paramsWithResolvedCwd.runId;
				const nestedScope = nestedResolutionScopeForExecutor(deps);
				const sessionRoots = trustedSessionRootsForStatus(ctx, deps);
				if (paramsWithResolvedCwd.view === "fleet") {
					return inspectSubagentStatus(paramsWithResolvedCwd, {
						state: deps.state,
						nested: nestedScope,
						sessionRoots,
					});
				}
				if (targetRunId) {
					try {
						const resolved = resolveSubagentRunId(targetRunId, { state: deps.state, nested: nestedScope });
						if (resolved?.kind === "foreground") {
							const foreground = getForegroundControl(deps.state, resolved.id);
							if (foreground) {
								if (paramsWithResolvedCwd.view === "transcript") {
									return {
										content: [
											{
												type: "text",
												text: "Live foreground transcript is already visible in the expanded running subagent result. Persisted session transcript becomes inspectable after the foreground run completes when sessions are enabled.",
											},
										],
										details: { mode: "management", results: [] },
									};
								}
								return foregroundStatusResult(foreground);
							}
						}
					} catch (error) {
						const message = error instanceof Error ? error.message : String(error);
						return {
							content: [{ type: "text", text: message }],
							isError: true,
							details: { mode: "management", results: [] },
						};
					}
				} else {
					const foreground = getForegroundControl(deps.state, undefined);
					if (foreground && paramsWithResolvedCwd.view !== "transcript") return foregroundStatusResult(foreground);
					if (foreground && paramsWithResolvedCwd.view === "transcript") {
						return {
							content: [
								{
									type: "text",
									text: "Live foreground transcript is already visible in the expanded running subagent result. Pass an async run id to inspect a background transcript.",
								},
							],
							details: { mode: "management", results: [] },
						};
					}
				}
				return inspectSubagentStatus(paramsWithResolvedCwd, {
					state: deps.state,
					nested: nestedScope,
					sessionRoots,
				});
			}
			if (action === "resume") {
				return resumeAsyncRun({ params: paramsWithResolvedCwd, requestCwd, ctx, deps });
			}
			if (action === "steer") {
				if (!subagentCommunicationEnabled(requestCwd, getAgentDir())) {
					return {
						content: [
							{
								type: "text",
								text: "Subagent communication is off in /settings. Wait for the child to complete instead of steering it.",
							},
						],
						isError: true,
						details: { mode: "management", results: [] },
					};
				}
				deps.state.currentSessionId = resolveCurrentSessionId(ctx.sessionManager);
				const message = (paramsWithResolvedCwd.message ?? paramsWithResolvedCwd.task ?? "").trim();
				if (!message)
					return {
						content: [{ type: "text", text: "action='steer' requires message." }],
						isError: true,
						details: { mode: "management", results: [] },
					};
				const targetRunId = paramsWithResolvedCwd.runId ?? paramsWithResolvedCwd.id;
				if (paramsWithResolvedCwd.dir) {
					try {
						const location = resolveAsyncRunLocation(paramsWithResolvedCwd, ASYNC_DIR, RESULTS_DIR);
						const runId =
							location.resolvedId ??
							targetRunId ??
							path.basename(location.asyncDir ?? paramsWithResolvedCwd.dir);
						return steerAsyncRun({
							state: deps.state,
							runId,
							message,
							index: paramsWithResolvedCwd.index,
							kill: deps.kill,
							location,
							signal,
							recover: ({ absoluteDeadlineAt, ...limits }) =>
								resumeAsyncRun({
									params: { ...limits, action: "resume", id: runId, message },
									requestCwd,
									ctx,
									deps,
									absoluteDeadlineAt,
								}),
						});
					} catch (error) {
						const text = error instanceof Error ? error.message : String(error);
						return {
							content: [{ type: "text", text }],
							isError: true,
							details: { mode: "management", results: [] },
						};
					}
				}
				if (!targetRunId)
					return {
						content: [{ type: "text", text: "action='steer' requires id or dir." }],
						isError: true,
						details: { mode: "management", results: [] },
					};
				let resolved: ResolvedSubagentRunId | undefined;
				try {
					resolved = resolveSubagentRunId(targetRunId, {
						state: deps.state,
						nested: nestedResolutionScopeForExecutor(deps),
					});
				} catch (error) {
					const text = error instanceof Error ? error.message : String(error);
					return {
						content: [{ type: "text", text }],
						isError: true,
						details: { mode: "management", results: [] },
					};
				}
				if (resolved?.kind === "nested")
					return steerNestedRun({ target: resolved, message, index: paramsWithResolvedCwd.index, signal });
				if (resolved?.kind === "foreground")
					return {
						content: [
							{
								type: "text",
								text: "action='steer' currently supports live async Pi child sessions only; use action='interrupt' or action='resume' for foreground runs.",
							},
						],
						isError: true,
						details: { mode: "management", results: [] },
					};
				if (resolved?.kind !== "async")
					return {
						content: [{ type: "text", text: `No async run found for '${targetRunId}'.` }],
						isError: true,
						details: { mode: "management", results: [] },
					};
				return steerAsyncRun({
					state: deps.state,
					runId: resolved.id,
					message,
					index: paramsWithResolvedCwd.index,
					kill: deps.kill,
					location: resolved.location,
					signal,
					recover: ({ absoluteDeadlineAt, ...limits }) =>
						resumeAsyncRun({
							params: { ...limits, action: "resume", id: resolved!.id, message },
							requestCwd,
							ctx,
							deps,
							absoluteDeadlineAt,
						}),
				});
			}
			if (action === "append-step") {
				return appendStepToAsyncChain({ params: paramsWithResolvedCwd, requestCwd, ctx, deps });
			}
			if (
				action === "schedule" ||
				action === "schedule-list" ||
				action === "schedule-status" ||
				action === "schedule-cancel"
			) {
				if (!deps.handleScheduledRunAction) {
					return {
						content: [{ type: "text", text: `Action '${action}' is not available in this subagent context.` }],
						isError: true,
						details: { mode: "management", results: [] },
					};
				}
				return deps.handleScheduledRunAction(paramsWithResolvedCwd, ctx);
			}
			if (action === "stop") {
				const targetRunId = paramsWithResolvedCwd.runId ?? paramsWithResolvedCwd.id;
				let resolved: ResolvedSubagentRunId | undefined;
				if (paramsWithResolvedCwd.dir) {
					try {
						const location = resolveAsyncRunLocation(paramsWithResolvedCwd, ASYNC_DIR, RESULTS_DIR);
						// Non-null: with dir set the location has an asyncDir, so getAsyncInterruptTarget finds a target.
						return stopAsyncRun(
							deps.state,
							location.resolvedId ??
								targetRunId ??
								path.basename(location.asyncDir ?? paramsWithResolvedCwd.dir),
							deps.kill,
							location,
						)!;
					} catch (error) {
						const text = error instanceof Error ? error.message : String(error);
						return {
							content: [{ type: "text", text }],
							isError: true,
							details: { mode: "management", results: [] },
						};
					}
				}
				if (!targetRunId)
					return {
						content: [{ type: "text", text: "action='stop' requires id or dir." }],
						isError: true,
						details: { mode: "management", results: [] },
					};
				try {
					resolved = resolveSubagentRunId(targetRunId, {
						state: deps.state,
						nested: nestedResolutionScopeForExecutor(deps),
					});
				} catch (error) {
					const message = error instanceof Error ? error.message : String(error);
					return {
						content: [{ type: "text", text: message }],
						isError: true,
						details: { mode: "management", results: [] },
					};
				}
				if (resolved?.kind === "nested")
					return {
						content: [
							{ type: "text", text: "action='stop' supports current-session top-level async runs only." },
						],
						isError: true,
						details: { mode: "management", results: [] },
					};
				if (resolved?.kind === "foreground")
					return {
						content: [
							{
								type: "text",
								text: "action='stop' supports async runs only. Use action='interrupt' for foreground runs.",
							},
						],
						isError: true,
						details: { mode: "management", results: [] },
					};
				const stopResult = stopAsyncRun(
					deps.state,
					resolved?.kind === "async" ? resolved.id : targetRunId,
					deps.kill,
					resolved?.kind === "async" ? resolved.location : undefined,
				);
				if (stopResult) return stopResult;
				return {
					content: [{ type: "text", text: "No stoppable async run found in this session." }],
					isError: true,
					details: { mode: "management", results: [] },
				};
			}
			if (action === "interrupt") {
				const targetRunId = paramsWithResolvedCwd.runId ?? paramsWithResolvedCwd.id;
				if (targetRunId !== undefined && !targetRunId.trim()) {
					return {
						content: [{ type: "text", text: "Explicit interrupt id must be non-empty." }],
						isError: true,
						details: { mode: "management", results: [] },
					};
				}
				let resolved: ResolvedSubagentRunId | undefined;
				if (targetRunId) {
					try {
						resolved = resolveSubagentRunId(targetRunId, {
							state: deps.state,
							nested: nestedResolutionScopeForExecutor(deps),
						});
					} catch (error) {
						const message = error instanceof Error ? error.message : String(error);
						return {
							content: [{ type: "text", text: message }],
							isError: true,
							details: { mode: "management", results: [] },
						};
					}
				}
				if (resolved?.kind === "nested") return interruptNestedRun(resolved);
				const foreground = getForegroundControl(
					deps.state,
					resolved?.kind === "foreground" ? resolved.id : targetRunId,
				);
				if (foreground?.interrupt) {
					const interrupted = foreground.interrupt();
					if (interrupted) {
						foreground.updatedAt = Date.now();
						foreground.currentActivityState = undefined;
						return {
							content: [{ type: "text", text: `Interrupt requested for foreground run ${foreground.runId}.` }],
							details: { mode: "management", results: [] },
						};
					}
					return {
						content: [
							{
								type: "text",
								text: `Foreground run ${foreground.runId} has no active child step to interrupt.`,
							},
						],
						isError: true,
						details: { mode: "management", results: [] },
					};
				}
				const asyncInterruptResult = interruptAsyncRun(
					deps.state,
					resolved?.kind === "async" ? resolved.id : targetRunId,
					deps.kill,
					resolved?.kind === "async" ? resolved.location : undefined,
				);
				if (asyncInterruptResult) return asyncInterruptResult;
				return {
					content: [{ type: "text", text: "No interrupt-capable run found in this session." }],
					isError: true,
					details: { mode: "management", results: [] },
				};
			}
			// Every supported control action returns above. Named-agent CRUD actions are
			// intentionally absent from SUBAGENT_ACTIONS and have no fallback handler.
			return {
				content: [{ type: "text", text: `Unknown action: ${action}. Valid: ${SUBAGENT_ACTIONS.join(", ")}` }],
				isError: true,
				details: { mode: "management" as const, results: [] },
			};
		}

		const { blocked, depth, maxDepth } = checkSubagentDepth(deps.config.maxSubagentDepth);
		if (blocked) {
			return {
				content: [
					{
						type: "text",
						text:
							`Nested subagent call blocked (depth=${depth}, max=${maxDepth}). ` +
							"You are running at the maximum subagent nesting depth. " +
							"Complete your current task directly without delegating to further subagents.",
					},
				],
				isError: true,
				details: { mode: "single" as const, results: [] },
			};
		}

		const normalized = normalizeRepeatedParallelCounts(paramsWithResolvedCwd);
		if (normalized.error) return normalized.error;
		const normalizedParams = normalized.params!;

		let effectiveParams = normalizedParams;
		const runToolBudget = resolveToolBudget(effectiveParams.toolBudget, "toolBudget");
		if (runToolBudget.error) return buildRequestedModeError(effectiveParams, runToolBudget.error);
		const configToolBudget = resolveToolBudget(deps.config.toolBudget, "config.toolBudget");
		if (configToolBudget.error) return buildRequestedModeError(effectiveParams, configToolBudget.error);

		const effectiveCwd = effectiveParams.cwd ?? ctx.cwd;
		const parentSessionFile = ctx.sessionManager.getSessionFile() ?? null;
		deps.state.currentSessionId = resolveCurrentSessionId(ctx.sessionManager);
		const runId = randomUUID().slice(0, 8);
		const parentPermissionMode = snapshotParentPermissionMode(ctx.sessionManager.getSessionId() ?? undefined);
		let internalized: ReturnType<typeof internalizePromptDrivenChildren>;
		try {
			internalized = internalizePromptDrivenChildren(effectiveParams, {
				runId,
				parentMode: parentPermissionMode,
				dynamicFanoutMaxItems: deps.config.chain?.dynamicFanout?.maxItems,
			});
		} catch (error) {
			return buildRequestedModeError(effectiveParams, error instanceof Error ? error.message : String(error));
		}
		effectiveParams = internalized.params;
		const discoveredAgents = internalized.agents;
		const modelScope = undefined;
		const foregroundTimeout = resolveForegroundTimeout(effectiveParams);
		if (foregroundTimeout.error) return buildRequestedModeError(effectiveParams, foregroundTimeout.error);
		const turnBudget = resolveTurnBudgetConfig(effectiveParams.turnBudget ?? deps.config.turnBudget);
		if (turnBudget.error) return buildRequestedModeError(effectiveParams, turnBudget.error);
		const contextPolicy = resolveAgentDefaultContextPolicy(internalized.params);
		effectiveParams = contextPolicy.params;
		const sessionName = resolveIntercomSessionTarget(deps.pi.getSessionName(), ctx.sessionManager.getSessionId());
		const intercomBridge = resolveIntercomBridge({
			config: deps.config.intercomBridge,
			cwd: ctx.cwd,
			context: effectiveParams.context,
			orchestratorTarget: sessionName,
		});
		const agents = intercomBridge.active
			? discoveredAgents.map((agent) => applyIntercomBridgeToAgent(agent, intercomBridge))
			: discoveredAgents;
		const inheritedNestedRoute = resolveInheritedNestedRouteFromEnv();
		const nestedParentAddress = inheritedNestedRoute ? resolveNestedParentAddressFromEnv() : undefined;
		const nestedRoute = inheritedNestedRoute ?? createNestedRoute(runId);
		const hasChain = (effectiveParams.chain?.length ?? 0) > 0;
		const hasTasks = (effectiveParams.tasks?.length ?? 0) > 0;
		const hasSingle = !hasChain && !hasTasks && Boolean(effectiveParams.task);
		const allowClarifyTaskPrompt =
			hasChain &&
			effectiveParams.clarify === true &&
			ctx.hasUI &&
			!(effectiveParams.chain?.some(isParallelStep) ?? false);

		const validationError = validateExecutionInput(
			effectiveParams,
			hasChain,
			hasTasks,
			hasSingle,
			allowClarifyTaskPrompt,
		);
		if (validationError) return validationError;

		let forkSessionFileForIndex: (idx?: number) => string | undefined = () => undefined;
		let forkThinkingOverrideForIndex: (idx?: number) => ChildRuntimeConfig["thinking"] | undefined = () => undefined;
		let prepareForkThinking = (_agentName: string, _index: number, _modelOverride?: string): void => {};
		const forkThinkingRequirements = new Map<number, boolean>();
		const forkThinkingDowngrades = new Map<number, string>();
		try {
			const forkAvailableModels = contextPolicy.usesFork ? ctx.modelRegistry.getAvailable().map(toModelInfo) : [];
			prepareForkThinking = (agentName, index, modelOverride) => {
				const agentConfig = agents.find((agent) => agent.name === agentName);
				const primaryModel = resolveEffectiveSubagentModel(
					modelOverride,
					agentConfig?.model,
					ctx.model,
					forkAvailableModels,
					ctx.model?.provider,
				);
				const candidates = buildModelCandidates(
					primaryModel,
					agentConfig?.fallbackModels,
					forkAvailableModels,
					ctx.model?.provider,
				);
				forkThinkingRequirements.set(
					index,
					candidates.length === 0 ||
						candidates.some((candidate) =>
							forkedChildRequiresThinkingOff(candidate, forkAvailableModels, ctx.model?.provider),
						),
				);
			};
			const forkContextResolver = createForkContextResolver(
				ctx.sessionManager,
				contextPolicy.usesFork ? "fork" : undefined,
				{
					forceThinkingOffForIndex: (index) => forkThinkingRequirements.get(index) ?? true,
				},
			);
			forkSessionFileForIndex = forkContextResolver.sessionFileForIndex;
			forkThinkingOverrideForIndex = forkContextResolver.thinkingOverrideForIndex;
		} catch (error) {
			return toExecutionErrorResult(effectiveParams, error);
		}
		const backgroundRequestedWhileClarifying =
			(hasChain || hasTasks) && effectiveParams.async === true && effectiveParams.clarify === true;
		const effectiveAsync = subagentLaunchRunsAsync(effectiveParams);
		const controlConfig = resolveControlConfig(deps.config.control, effectiveParams.control);

		const artifactConfig: ArtifactConfig = {
			...DEFAULT_ARTIFACT_CONFIG,
			enabled: effectiveParams.artifacts !== false,
		};
		const artifactsDir = getArtifactsDir(parentSessionFile);

		let sessionRoot: string;
		if (effectiveParams.sessionDir) {
			// Children write their session files there, so read-only runs keep lunR's own session directory.
			if (parentPermissionMode === "read-only") {
				return buildRequestedModeError(
					effectiveParams,
					`Read-only mode cannot put subagent session files in ${effectiveParams.sessionDir}. Leave sessionDir unset.`,
				);
			}
			sessionRoot = path.resolve(deps.expandTilde(effectiveParams.sessionDir));
		} else {
			const baseSessionRoot = deps.config.defaultSessionDir
				? path.resolve(deps.expandTilde(deps.config.defaultSessionDir))
				: deps.getSubagentSessionRoot(parentSessionFile);
			// Without a parent session this is a new temp dir only this run uses. Foreground children end
			// with lunR; a background run may outlive it and keeps the dir.
			if (!deps.config.defaultSessionDir && !parentSessionFile && !effectiveAsync) removeOnExit(baseSessionRoot);
			sessionRoot = path.join(baseSessionRoot, runId);
		}
		try {
			fs.mkdirSync(sessionRoot, { recursive: true });
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			return toExecutionErrorResult(
				effectiveParams,
				new Error(`Failed to create session directory '${sessionRoot}': ${message}`),
			);
		}
		const sessionDirForIndex = (idx?: number) => path.join(sessionRoot, `run-${idx ?? 0}`);
		const forkSessionFileForTask: ForkSessionFileForTask = (agentName, idx = 0, modelOverride) => {
			if (!shouldForkAgent(contextPolicy, agentName)) return undefined;
			prepareForkThinking(agentName, idx, modelOverride);
			return forkSessionFileForIndex(idx);
		};
		const forkThinkingOverrideForTask: ForkThinkingOverrideForTask = (agentName, idx = 0, modelOverride) => {
			if (!shouldForkAgent(contextPolicy, agentName)) return undefined;
			prepareForkThinking(agentName, idx, modelOverride);
			const override = forkThinkingOverrideForIndex(idx);
			if (override === "off") forkThinkingDowngrades.set(idx, agentName);
			return override;
		};
		const childSessionFileForTask: ForkSessionFileForTask = (agentName, idx, modelOverride) =>
			forkSessionFileForTask(agentName, idx, modelOverride) ?? path.join(sessionDirForIndex(idx), "session.jsonl");
		const childSessionFileForIndex = (idx?: number) => path.join(sessionDirForIndex(idx), "session.jsonl");
		try {
			if (!(effectiveParams.clarify === true && ctx.hasUI)) {
				preflightForkSessionsForStaticTasks(
					contextPolicy.params,
					contextPolicy,
					forkSessionFileForTask,
					deps.config.chain?.dynamicFanout?.maxItems,
				);
			}
		} catch (error) {
			return toExecutionErrorResult(effectiveParams, error);
		}
		const chainBindingsError = validateExecutionChainBindings(
			effectiveParams,
			deps.config.chain?.dynamicFanout?.maxItems,
		);
		if (chainBindingsError) return chainBindingsError;

		const onUpdateWithContext = onUpdate
			? (r: AgentToolResult<Details>) => onUpdate(withForkContext(r, effectiveParams.context))
			: undefined;

		const foregroundMode: "single" | "parallel" | "chain" = hasChain ? "chain" : hasTasks ? "parallel" : "single";
		const spawnLimitError = reserveSubagentSpawns({
			state: deps.state,
			config: deps.config,
			sessionId: deps.state.currentSessionId,
			requested: countRequestedSubagentSpawns(effectiveParams, deps.config),
			mode: foregroundMode,
		});
		if (spawnLimitError) return spawnLimitError;

		const execData: ExecutionContextData = {
			params: contextPolicy.params,
			effectiveCwd,
			ctx,
			signal,
			onUpdate: onUpdateWithContext,
			agents,
			runId,
			sessionRoot,
			sessionDirForIndex,
			sessionFileForIndex: childSessionFileForIndex,
			sessionFileForTask: childSessionFileForTask,
			thinkingOverrideForTask: forkThinkingOverrideForTask,
			artifactConfig,
			artifactsDir,
			backgroundRequestedWhileClarifying,
			effectiveAsync,
			controlConfig,
			intercomBridge,
			nestedRoute,
			timeoutMs: foregroundTimeout.timeoutMs,
			turnBudget: turnBudget.turnBudget,
			toolBudget: runToolBudget.toolBudget,
			configToolBudget: configToolBudget.toolBudget,
			contextPolicy,
			modelScope,
			parentSessionId: deps.state.currentSessionId,
		};

		const foregroundControl = effectiveAsync
			? undefined
			: {
					runId,
					mode: foregroundMode,
					startedAt: Date.now(),
					updatedAt: Date.now(),
					currentAgent: undefined,
					currentChildId: undefined,
					currentIndex: undefined,
					currentActivityState: undefined,
					nestedRoute,
					interrupt: undefined,
				};
		if (foregroundControl) {
			deps.state.foregroundControls.set(runId, foregroundControl);
			deps.state.lastForegroundControlId = runId;
		}

		const writeNestedForegroundEvent = (
			type: "subagent.nested.started" | "subagent.nested.completed",
			result?: AgentToolResult<Details>,
		): void => {
			if (!inheritedNestedRoute || !nestedParentAddress) return;
			const now = Date.now();
			const details = result?.details;
			const state =
				type === "subagent.nested.started"
					? "running"
					: details?.results.some((child) => child.interrupted || child.detached)
						? "paused"
						: result?.isError || details?.results.some((child) => child.exitCode !== 0)
							? "failed"
							: "complete";
			const errorText = result?.isError ? result.content.find((item) => item.type === "text")?.text : undefined;
			const internalChildKeys =
				hasTasks && effectiveParams.tasks
					? effectiveParams.tasks.map((task) => task.agent)
					: hasChain && effectiveParams.chain
						? effectiveParams.chain.flatMap((step) =>
								isParallelStep(step)
									? step.parallel.map((task) => task.agent)
									: isDynamicParallelStep(step)
										? [step.parallel.agent]
										: [(step as SequentialStep).agent],
							)
						: effectiveParams.agent
							? [effectiveParams.agent]
							: [];
			const childrenForSummary =
				hasTasks && effectiveParams.tasks
					? effectiveParams.tasks.map((task) => task.description || task.agent || "child")
					: hasChain && effectiveParams.chain
						? effectiveParams.chain.flatMap(getStepAgents)
						: [effectiveParams.description || effectiveParams.agent || "child"];
			const leafIntercomTarget =
				intercomBridge.active && internalChildKeys[0]
					? resolveSubagentIntercomTarget(runId, internalChildKeys[0], 0)
					: undefined;
			try {
				writeNestedEvent(inheritedNestedRoute, {
					type,
					ts: now,
					parentRunId: nestedParentAddress.parentRunId,
					parentStepIndex: nestedParentAddress.parentStepIndex,
					child: {
						id: runId,
						parentRunId: nestedParentAddress.parentRunId,
						parentStepIndex: nestedParentAddress.parentStepIndex,
						depth: nestedParentAddress.depth,
						path: nestedParentAddress.path,
						ownerIntercomTarget: process.env.PI_SUBAGENT_INTERCOM_SESSION_NAME,
						leafIntercomTarget,
						intercomTarget: leafIntercomTarget,
						ownerState: state === "running" ? "live" : "gone",
						mode: foregroundMode,
						state,
						agent: childrenForSummary[0],
						agents: childrenForSummary,
						startedAt: foregroundControl?.startedAt ?? now,
						...(state !== "running" ? { endedAt: now } : {}),
						lastUpdate: now,
						...(details?.totalCost ? { totalCost: details.totalCost } : {}),
						...(errorText ? { error: errorText } : {}),
						...(details?.results.length
							? {
									steps: details.results.map((child) => ({
										agent: child.agent,
										status:
											child.interrupted || child.detached
												? "paused"
												: child.exitCode === 0
													? "complete"
													: "failed",
										...(child.sessionFile ? { sessionFile: child.sessionFile } : {}),
										...(child.error ? { error: child.error } : {}),
									})),
								}
							: {}),
					},
				});
			} catch (error) {
				console.error("Failed to emit nested foreground status event:", error);
			}
		};

		let nestedForegroundStarted = false;
		try {
			const asyncResult = runAsyncPath(execData, deps);
			if (asyncResult)
				return withForkContext(withForkThinkingNotes(asyncResult, forkThinkingDowngrades), effectiveParams.context);
			if (foregroundControl) {
				writeNestedForegroundEvent("subagent.nested.started");
				nestedForegroundStarted = true;
			}
			if (hasChain && effectiveParams.chain) {
				const result = await runChainPath(execData, deps);
				writeNestedForegroundEvent("subagent.nested.completed", result);
				return withForkContext(withForkThinkingNotes(result, forkThinkingDowngrades), effectiveParams.context);
			}
			if (hasTasks && effectiveParams.tasks) {
				const result = await runParallelPath(execData, deps);
				writeNestedForegroundEvent("subagent.nested.completed", result);
				return withForkContext(withForkThinkingNotes(result, forkThinkingDowngrades), effectiveParams.context);
			}
			if (hasSingle) {
				const result = await runSinglePath(execData, deps);
				writeNestedForegroundEvent("subagent.nested.completed", result);
				return withForkContext(withForkThinkingNotes(result, forkThinkingDowngrades), effectiveParams.context);
			}
		} catch (error) {
			const errorResult = withForkThinkingNotes(
				toExecutionErrorResult(effectiveParams, error),
				forkThinkingDowngrades,
			);
			if (nestedForegroundStarted) writeNestedForegroundEvent("subagent.nested.completed", errorResult);
			return errorResult;
		} finally {
			if (foregroundControl) {
				clearPendingForegroundControlNotices(deps.state, runId);
				deps.state.foregroundControls.delete(runId);
				if (deps.state.lastForegroundControlId === runId) {
					deps.state.lastForegroundControlId = null;
				}
			}
		}

		return withForkContext(
			{
				content: [{ type: "text", text: "Invalid params" }],
				isError: true,
				details: { mode: "single" as const, results: [] },
			},
			effectiveParams.context,
		);
	};

	const executeWithSingleDispatchGuard = async (
		id: string,
		params: SubagentParamsLike,
		signal: AbortSignal | undefined,
		onUpdate: ((r: AgentToolResult<Details>) => void) | undefined,
		ctx: ExtensionContext,
	): Promise<AgentToolResult<Details>> => {
		const requestParams = resolveSubagentRequestParams(params);
		if (requestParams.action) return execute(id, requestParams, signal, onUpdate, ctx);
		const runsForeground = !subagentLaunchRunsAsync(requestParams);
		if (!runsForeground) return execute(id, requestParams, signal, onUpdate, ctx);
		const limit = resolveTopLevelParallelConcurrency(undefined, deps.config.parallel?.concurrency);
		const inFlight = deps.state.foregroundSubagentInFlight ?? 0;
		if (inFlight >= limit) return foregroundCapacityResult(requestParams, inFlight, limit);
		deps.state.foregroundSubagentInFlight = inFlight + 1;
		try {
			return await execute(id, requestParams, signal, onUpdate, ctx);
		} finally {
			deps.state.foregroundSubagentInFlight = Math.max(0, (deps.state.foregroundSubagentInFlight ?? 1) - 1);
		}
	};

	return { execute: executeWithSingleDispatchGuard };
}
