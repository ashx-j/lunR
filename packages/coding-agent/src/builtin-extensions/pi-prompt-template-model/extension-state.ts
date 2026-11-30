import type { Api, Model } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { SubagentOverride } from "./args.ts";
import type { ChainStepOrParallel, ParallelChainStep } from "./chain-parser.ts";
import { notify } from "./notifications.ts";
import type { PromptWithModel } from "./prompt-loader.ts";
import type { PendingSkillMessage } from "./skill-message.ts";

export interface LoopState {
	currentIteration: number;
	totalIterations: number | null;
	rotationLabel?: string;
}

interface FreshCollapse {
	targetId: string;
	task: string;
	iteration: number;
	totalIterations: number | null;
}

interface BoomerangCollapse {
	targetId: string;
	task: string;
	previousSummaries: string[];
}

export interface ExecutionErrorState {
	hasError: boolean;
	error: unknown;
}

export interface PromptTurnRestore {
	originalModel: Model<Api> | undefined;
	originalThinking: ThinkingLevel | undefined;
}

/** What one extension factory shares between its commands, runners and session hooks. The default export in index.ts builds it. */
export interface PromptModelState {
	pi: ExtensionAPI;
	prompts: Map<string, PromptWithModel>;
	chainPrompts: Map<string, PromptWithModel>;
	/** Model and thinking level to restore at agent_end after a single prompt with `restore`. */
	previousModel: Model<Api> | undefined;
	previousThinking: ThinkingLevel | undefined;
	pendingSkillMessage: PendingSkillMessage | undefined;
	runtimeModel: Model<Api> | undefined;
	chainActive: boolean;
	loopState: LoopState | null;
	freshCollapse: FreshCollapse | null;
	boomerangCollapse: BoomerangCollapse | null;
	accumulatedSummaries: string[];
	lastDiagnostics: string;
	storedCommandCtx: ExtensionCommandContext | null;
}

export const UNLIMITED_LOOP_CAP = 999;

export function sameModel(a: Model<Api> | undefined, b: Model<Api> | undefined): boolean {
	if (!a || !b) return a === b;
	return a.provider === b.provider && a.id === b.id;
}

export function getCurrentModel(state: PromptModelState, ctx: Pick<ExtensionContext, "model">): Model<Api> | undefined {
	return state.runtimeModel ?? ctx.model;
}

export function consumePendingSkillMessage(state: PromptModelState) {
	if (!state.pendingSkillMessage) return undefined;
	const message = state.pendingSkillMessage;
	state.pendingSkillMessage = undefined;
	return message;
}

export async function waitForTurnStart(ctx: ExtensionContext) {
	while (ctx.isIdle()) {
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
}

export function shouldDelegatePrompt(prompt: PromptWithModel, override?: SubagentOverride): boolean {
	return prompt.subagent !== undefined || override?.enabled === true;
}

export function isParallelChainStep(step: ChainStepOrParallel): step is ParallelChainStep {
	return "parallel" in step;
}

export async function restoreSessionState(
	state: PromptModelState,
	ctx: ExtensionContext,
	originalModel: Model<Api> | undefined,
	originalThinking: ThinkingLevel | undefined,
	currentModel?: Model<Api>,
	currentThinking?: ThinkingLevel,
) {
	const restoredParts: string[] = [];
	const shouldRestoreThinking =
		originalThinking !== undefined && (currentThinking === undefined || currentThinking !== originalThinking);

	if (originalModel && !sameModel(originalModel, currentModel)) {
		const restoredModel = await state.pi.setModel(originalModel);
		if (restoredModel) {
			state.runtimeModel = originalModel;
			restoredParts.push(originalModel.id);
		} else {
			notify(ctx, `Failed to restore model ${originalModel.provider}/${originalModel.id}`, "error");
		}
	}
	if (shouldRestoreThinking) {
		restoredParts.push(`thinking:${originalThinking}`);
		state.pi.setThinkingLevel(originalThinking);
	}
	if (restoredParts.length > 0) {
		notify(ctx, `Restored to ${restoredParts.join(", ")}`, "info");
	}
}

export async function restoreAfterExecution(
	state: PromptModelState,
	ctx: ExtensionContext,
	shouldRestore: boolean,
	originalModel: Model<Api> | undefined,
	originalThinking: ThinkingLevel | undefined,
	currentModel: Model<Api> | undefined,
	currentThinking: ThinkingLevel | undefined,
	errorState: ExecutionErrorState,
	phase: "loop" | "chain",
): Promise<ExecutionErrorState> {
	if (!shouldRestore) return errorState;

	try {
		await restoreSessionState(state, ctx, originalModel, originalThinking, currentModel, currentThinking);
	} catch (error) {
		if (errorState.hasError) {
			notify(
				ctx,
				`Failed to restore session state after ${phase} error: ${error instanceof Error ? error.message : String(error)}`,
				"error",
			);
			return errorState;
		}
		return { hasError: true, error };
	}

	return errorState;
}

export function notifyLoopCompletion(
	ctx: ExtensionContext,
	completedIterations: number,
	totalIterations: number | null,
	effectiveMax: number,
	converged: boolean,
	requireMultipleIterations: boolean,
) {
	if (converged) {
		const convergedLabel =
			totalIterations !== null ? `${completedIterations}/${totalIterations}` : `${completedIterations}`;
		notify(ctx, `Loop converged at ${convergedLabel} (no changes)`, "info");
		return;
	}

	if (completedIterations === 0) return;
	if (requireMultipleIterations && effectiveMax <= 1) return;

	if (totalIterations !== null) {
		notify(ctx, `Loop finished: ${completedIterations}/${totalIterations} iterations`, "info");
		return;
	}
	if (completedIterations === effectiveMax) {
		notify(ctx, `Loop finished: ${completedIterations} iterations (cap reached)`, "info");
		return;
	}
	notify(ctx, `Loop finished: ${completedIterations} iterations`, "info");
}

export function updateLoopStatus(state: PromptModelState, ctx: ExtensionContext) {
	if (!ctx.hasUI) return;
	if (state.loopState) {
		const suffix = state.loopState.rotationLabel ? ` · ${state.loopState.rotationLabel}` : "";
		const label =
			state.loopState.totalIterations !== null
				? `loop ${state.loopState.currentIteration}/${state.loopState.totalIterations}${suffix}`
				: `loop ${state.loopState.currentIteration}${suffix}`;
		ctx.ui.setStatus("prompt-loop", ctx.ui.theme.fg("warning", label));
	} else {
		ctx.ui.setStatus("prompt-loop", undefined);
	}
}
