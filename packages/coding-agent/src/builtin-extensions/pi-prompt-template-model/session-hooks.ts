import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
	consumePendingSkillMessage,
	getCurrentModel,
	type PromptModelState,
	restoreSessionState,
} from "./extension-state.ts";
import { generateBoomerangSummary, generateIterationSummary } from "./loop-utils.ts";
import { refreshPrompts } from "./prompt-commands.ts";
import type { createToolManager } from "./tool-manager.ts";

type ToolManager = ReturnType<typeof createToolManager>;

function resetSessionScopedState(state: PromptModelState, toolManager: ToolManager, ctx: ExtensionContext) {
	state.storedCommandCtx = null;
	state.pendingSkillMessage = undefined;
	state.previousModel = undefined;
	state.previousThinking = undefined;
	state.runtimeModel = ctx.model;
	state.boomerangCollapse = null;
	toolManager.clearQueue();
	refreshPrompts(state, ctx.cwd, ctx);
}

/** Registers the session hooks: state reset, model tracking, loop guidance and skill injection, restore at agent_end, and fresh and boomerang summaries. */
export function registerSessionHooks(state: PromptModelState, toolManager: ToolManager) {
	const { pi } = state;
	pi.on("session_start", async (_event, ctx) => {
		resetSessionScopedState(state, toolManager, ctx);
	});

	pi.on("model_select", async (event) => {
		state.runtimeModel = event.model;
	});

	pi.on("before_agent_start", async (event) => {
		let systemPrompt = event.systemPrompt;

		if (toolManager.isEnabled() && !state.loopState && !state.chainActive) {
			const toolGuidance = toolManager.getGuidance();
			const guidance = toolGuidance
				? `The run-prompt tool is available for running prompt template commands. ${toolGuidance}`
				: "The run-prompt tool is available for running prompt template commands.";
			systemPrompt += `\n\n${guidance}`;
		}

		if (state.loopState) {
			const iterText =
				state.loopState.totalIterations !== null
					? `iteration ${state.loopState.currentIteration} of ${state.loopState.totalIterations}`
					: `iteration ${state.loopState.currentIteration}`;
			systemPrompt += `\n\nYou are on ${iterText} of the same prompt. Previous iterations and their results are visible in the conversation above. Build on that work — focus on what remains to improve.`;
		}

		const skillMessage = consumePendingSkillMessage(state);
		const hasSystemPromptOverride = systemPrompt !== event.systemPrompt;
		if (!hasSystemPromptOverride && !skillMessage) return;

		return {
			...(hasSystemPromptOverride ? { systemPrompt } : {}),
			...(skillMessage ? { message: skillMessage } : {}),
		};
	});

	pi.on("agent_end", async (_event, ctx) => {
		if (state.chainActive) return;
		if (state.loopState) return;

		const restoreModel = state.previousModel;
		const restoreThinking = state.previousThinking;
		if (!restoreModel && restoreThinking === undefined && !toolManager.hasQueuedCommand()) return;

		state.runtimeModel = ctx.model;

		state.previousModel = undefined;
		state.previousThinking = undefined;

		const restoreFn = async () => {
			if (restoreModel || restoreThinking !== undefined) {
				await restoreSessionState(
					state,
					ctx,
					restoreModel,
					restoreThinking,
					getCurrentModel(state, ctx),
					pi.getThinkingLevel(),
				);
			}
		};
		const processed = await toolManager.processQueue(ctx, restoreFn);
		if (processed) return;
		await restoreFn();
	});

	pi.on("session_before_tree", async (event) => {
		if (state.boomerangCollapse && event.preparation.targetId === state.boomerangCollapse.targetId) {
			const summary = generateBoomerangSummary(event.preparation.entriesToSummarize, state.boomerangCollapse.task);
			return {
				summary: {
					summary: [...state.boomerangCollapse.previousSummaries, summary].join("\n\n---\n\n"),
				},
			};
		}

		if (!state.freshCollapse) return;
		if (event.preparation.targetId !== state.freshCollapse.targetId) return;

		const summary = generateIterationSummary(
			event.preparation.entriesToSummarize,
			state.freshCollapse.task,
			state.freshCollapse.iteration,
			state.freshCollapse.totalIterations,
		);
		state.accumulatedSummaries.push(summary);

		return {
			summary: {
				summary: state.accumulatedSummaries.join("\n\n---\n\n"),
			},
		};
	});
}
