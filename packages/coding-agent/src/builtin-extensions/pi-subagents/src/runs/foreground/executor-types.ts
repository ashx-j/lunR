// The subagent tool's parameter, dependency and per-call context types, shared by the executor and its run paths.
import type { ThinkingLevel, AgentToolResult } from "@earendil-works/pi-agent-core";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { MainWatchdogRuntime } from "../../watchdog/runtime.ts";
import type { ModelScopeConfig } from "../shared/model-scope.ts";
import type { ChainStep, Materialized, MaterializedChainStep } from "../../shared/settings.ts";
import type { IntercomBridgeState } from "../../intercom/intercom-bridge.ts";
import type {
	AcceptanceInput,
	ToolBudgetConfig,
	TurnBudgetConfig,
	ControlConfig,
	MaxOutputConfig,
	SubagentState,
	ExtensionConfig,
	Details,
	ChildRuntimeConfig,
	ArtifactConfig,
	ResolvedControlConfig,
	NestedRouteInfo,
	ResolvedTurnBudget,
	ResolvedToolBudget,
} from "../../shared/types.ts";

export interface TaskParam {
	agent?: string;
	task: string;
	thinking?: ThinkingLevel;
	description?: string;
	permissions?: "full" | "read-only";
	cwd?: string;
	count?: number;
	output?: string | boolean;
	outputMode?: "inline" | "file-only";
	reads?: string[] | boolean;
	progress?: boolean;
	model?: string;
	tier?: "light" | "standard" | "heavy";
	skill?: string | string[] | boolean;
	acceptance?: AcceptanceInput;
	toolBudget?: ToolBudgetConfig;
}

export interface SubagentParamsLike {
	action?: string;
	id?: string;
	runId?: string;
	dir?: string;
	index?: number;
	view?: "fleet" | "transcript";
	lines?: number;
	agent?: string;
	task?: string;
	description?: string;
	permissions?: "full" | "read-only";
	message?: string;
	chain?: ChainStep[];
	tasks?: TaskParam[];
	concurrency?: number;
	worktree?: boolean;
	context?: "fresh" | "fork";
	async?: boolean;
	foregroundOnly?: boolean;
	timeoutMs?: number;
	maxRuntimeMs?: number;
	turnBudget?: TurnBudgetConfig;
	toolBudget?: ToolBudgetConfig;
	clarify?: boolean;
	control?: ControlConfig;
	sessionDir?: string;
	cwd?: string;
	maxOutput?: MaxOutputConfig;
	artifacts?: boolean;
	includeProgress?: boolean;
	model?: string;
	tier?: "light" | "standard" | "heavy";
	thinking?: string | false;
	scope?: string;
	target?: string;
	skill?: string | string[] | boolean;
	output?: string | boolean;
	outputMode?: "inline" | "file-only";
	chainDir?: string;
	acceptance?: AcceptanceInput;
	schedule?: string;
	scheduleName?: string;
}

/** SubagentParamsLike after internalizePromptDrivenChildren gave every child its agent (the child id). */
export type MaterializedParams = Omit<SubagentParamsLike, "tasks" | "chain"> & {
	tasks?: Materialized<TaskParam>[];
	chain?: MaterializedChainStep[];
};

export interface ExecutorDeps {
	pi: ExtensionAPI;
	state: SubagentState;
	config: ExtensionConfig;
	waitToolEnabled?: boolean;
	handleScheduledRunAction?: (params: SubagentParamsLike, ctx: ExtensionContext) => Promise<AgentToolResult<Details>>;
	watchdog?: MainWatchdogRuntime;
	tempArtifactsDir: string;
	getSubagentSessionRoot: (parentSessionFile: string | null) => string;
	expandTilde: (p: string) => string;
	allowMutatingManagementActions?: boolean;
	kill?: (pid: number, signal?: NodeJS.Signals | 0) => boolean;
}

export type ForkSessionFileForTask = (agentName: string, idx?: number, modelOverride?: string) => string | undefined;

export type ForkThinkingOverrideForTask = (
	agentName: string,
	idx?: number,
	modelOverride?: string,
) => ChildRuntimeConfig["thinking"] | undefined;

export interface ExecutionContextData {
	params: MaterializedParams;
	effectiveCwd: string;
	ctx: ExtensionContext;
	signal: AbortSignal | undefined;
	onUpdate?: (r: AgentToolResult<Details>) => void;
	agents: ChildRuntimeConfig[];
	runId: string;
	sessionRoot: string;
	sessionDirForIndex: (idx?: number) => string;
	sessionFileForIndex: (idx?: number) => string | undefined;
	sessionFileForTask: ForkSessionFileForTask;
	thinkingOverrideForTask: ForkThinkingOverrideForTask;
	artifactConfig: ArtifactConfig;
	artifactsDir: string;
	backgroundRequestedWhileClarifying: boolean;
	effectiveAsync: boolean;
	controlConfig: ResolvedControlConfig;
	intercomBridge: IntercomBridgeState;
	nestedRoute?: NestedRouteInfo;
	timeoutMs?: number;
	deadlineAt?: number;
	turnBudget?: ResolvedTurnBudget;
	toolBudget?: ResolvedToolBudget;
	configToolBudget?: ResolvedToolBudget;
	contextPolicy: AgentDefaultContextPolicy;
	modelScope?: ModelScopeConfig;
	parentSessionId: string | null;
}

export interface AgentDefaultContextPolicy<P extends SubagentParamsLike = SubagentParamsLike> {
	params: P;
	contextForAgent(agentName: string): "fresh" | "fork";
	usesFork: boolean;
}
