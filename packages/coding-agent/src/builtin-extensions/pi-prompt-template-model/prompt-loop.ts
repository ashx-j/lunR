import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { parseCommandArgs, type SubagentOverride } from "./args.ts";
import {
	UNLIMITED_LOOP_CAP,
	getCurrentModel,
	notifyLoopCompletion,
	restoreAfterExecution,
	shouldDelegatePrompt,
	updateLoopStatus,
	waitForTurnStart,
	type ExecutionErrorState,
	type PromptModelState,
} from "./extension-state.ts";
import { didIterationMakeChanges, getIterationEntries } from "./loop-utils.ts";
import { notify } from "./notifications.ts";
import { refreshPrompts } from "./prompt-commands.ts";
import type { PromptWithModel } from "./prompt-loader.ts";
import { executePromptStep } from "./prompt-step.ts";

/** Returns the session tree to `targetId` with a summary of the prompt's work (the `boomerang` field). */
export async function collapseBoomerangPrompt(
	state: PromptModelState,
	ctx: ExtensionCommandContext,
	name: string,
	targetId: string | null,
	previousSummaries: string[] = [],
) {
	if (!targetId) {
		notify(ctx, `Cannot boomerang prompt \`${name}\`: no session entry to return to.`, "warning");
		return;
	}

	state.boomerangCollapse = { targetId, task: name, previousSummaries };
	try {
		(globalThis as typeof globalThis & { __boomerangCollapseInProgress?: boolean }).__boomerangCollapseInProgress =
			true;
		const result = await ctx.navigateTree(targetId, { summarize: true });
		if (result.cancelled) notify(ctx, `Boomerang cancelled for prompt \`${name}\``, "warning");
	} finally {
		(globalThis as typeof globalThis & { __boomerangCollapseInProgress?: boolean }).__boomerangCollapseInProgress =
			false;
		state.boomerangCollapse = null;
	}
}

/** Runs a prompt for `--loop N` or its `loop` field: fresh collapses, model rotation, convergence and restore. */
export async function runPromptLoop(
	state: PromptModelState,
	name: string,
	cleanedArgs: string,
	totalIterations: number | null,
	freshFlag: boolean,
	converge: boolean,
	ctx: ExtensionCommandContext,
	subagentOverride?: SubagentOverride,
	cwdOverride?: string,
	promptOverrides?: Partial<Pick<PromptWithModel, "models" | "inheritContext">>,
) {
	const { pi } = state;
	refreshPrompts(state, ctx.cwd, ctx);
	const initialPrompt = state.prompts.get(name);
	if (!initialPrompt) {
		notify(ctx, `Prompt "${name}" no longer exists`, "error");
		return;
	}

	const savedModel = getCurrentModel(state, ctx);
	const savedThinking = pi.getThinkingLevel();
	let currentModel = savedModel;
	let currentThinking = savedThinking;
	const shouldRestore = initialPrompt.restore;
	const useFresh = freshFlag || initialPrompt.fresh === true;
	const shouldBoomerang = initialPrompt.boomerang === true;
	const effectiveMax = totalIterations ?? UNLIMITED_LOOP_CAP;
	const isUnlimited = totalIterations === null;
	const useConverge = converge && initialPrompt.converge !== false;
	const anchorId = useFresh || shouldBoomerang ? ctx.sessionManager.getLeafId() : null;

	state.loopState = { currentIteration: 1, totalIterations };
	state.accumulatedSummaries = [];
	updateLoopStatus(state, ctx);
	let completedIterations = 0;
	let converged = false;
	let loopErrorState: ExecutionErrorState = { hasError: false, error: undefined };
	let lastDelegatedText: string | undefined;
	let loopAborted = false;
	let boomerangPreviousSummaries: string[] = [];

	try {
		for (let i = 0; i < effectiveMax; i++) {
			state.loopState.currentIteration = i + 1;
			const iterationLabel = totalIterations !== null ? `${i + 1}/${totalIterations}` : `${i + 1}`;

			refreshPrompts(state, ctx.cwd, ctx);
			const prompt = state.prompts.get(name);
			if (!prompt) {
				notify(ctx, `Prompt "${name}" no longer exists`, "error");
				loopAborted = true;
				break;
			}
			const effectivePrompt = { ...prompt, ...(cwdOverride ? { cwd: cwdOverride } : {}), ...promptOverrides };
			let iterationPrompt = effectivePrompt;
			state.loopState!.rotationLabel = undefined;
			if (effectivePrompt.rotate && effectivePrompt.models.length > 1) {
				const rotationIndex = i % effectivePrompt.models.length;
				const rotatedThinking = effectivePrompt.thinkingLevels
					? effectivePrompt.thinkingLevels[rotationIndex]
					: effectivePrompt.thinking;
				iterationPrompt = {
					...effectivePrompt,
					models: [effectivePrompt.models[rotationIndex]],
					thinking: rotatedThinking,
				};
				const shortModel =
					effectivePrompt.models[rotationIndex].split("/").pop() || effectivePrompt.models[rotationIndex];
				const thinkingLabel = rotatedThinking ? ` ${rotatedThinking}` : "";
				state.loopState!.rotationLabel = `${shortModel}${thinkingLabel}`;
			}
			updateLoopStatus(state, ctx);
			const rotationSuffix = state.loopState!.rotationLabel ? ` [${state.loopState!.rotationLabel}]` : "";
			notify(ctx, `Loop ${iterationLabel}: ${name}${rotationSuffix}`, "info");

			const loopContext = state.loopState!.rotationLabel
				? `Loop ${iterationLabel} · ${state.loopState!.rotationLabel}`
				: `Loop ${iterationLabel}`;
			const iterationStartId = ctx.sessionManager.getLeafId();
			const stepResult = await executePromptStep(
				state,
				iterationPrompt,
				parseCommandArgs(cleanedArgs),
				ctx,
				currentModel,
				subagentOverride,
				undefined,
				undefined,
				loopContext,
			);
			if (stepResult === "aborted") {
				loopAborted = true;
				break;
			}
			const delegatedStep = shouldDelegatePrompt(iterationPrompt, subagentOverride);
			if (delegatedStep) {
				lastDelegatedText = stepResult.text;
			}

			currentModel = getCurrentModel(state, ctx);
			currentThinking = pi.getThinkingLevel();
			completedIterations++;

			const iterationChanged = delegatedStep
				? stepResult.changed
				: didIterationMakeChanges(getIterationEntries(ctx, iterationStartId));
			if (useConverge && (isUnlimited || effectiveMax > 1) && !iterationChanged) {
				converged = true;
				break;
			}

			if (useFresh && anchorId && i < effectiveMax - 1) {
				state.freshCollapse = { targetId: anchorId, task: name, iteration: i + 1, totalIterations };
				const result = await ctx.navigateTree(anchorId, { summarize: true });
				state.freshCollapse = null;
				if (result.cancelled) {
					loopAborted = true;
					notify(ctx, "Loop cancelled", "warning");
					break;
				}
			}
		}
	} catch (error) {
		loopErrorState = { hasError: true, error };
	} finally {
		loopErrorState = await restoreAfterExecution(
			state,
			ctx,
			shouldRestore,
			savedModel,
			savedThinking,
			getCurrentModel(state, ctx),
			pi.getThinkingLevel(),
			loopErrorState,
			"loop",
		);

		boomerangPreviousSummaries = state.accumulatedSummaries;
		state.loopState = null;
		state.pendingSkillMessage = undefined;
		state.freshCollapse = null;
		state.boomerangCollapse = null;
		state.accumulatedSummaries = [];
		updateLoopStatus(state, ctx);

		if (!loopErrorState.hasError) {
			notifyLoopCompletion(ctx, completedIterations, totalIterations, effectiveMax, converged, false);
		}
	}

	if (lastDelegatedText && !loopErrorState.hasError && !loopAborted) {
		const label = converged
			? `Delegated loop converged after ${completedIterations} iteration(s): ${name}`
			: `Delegated loop completed ${completedIterations} iteration(s): ${name}`;
		pi.sendUserMessage(`[${label}]\n\n${lastDelegatedText}`);
		await waitForTurnStart(ctx);
		await ctx.waitForIdle();
	}

	if (!loopErrorState.hasError && !loopAborted && shouldBoomerang) {
		await collapseBoomerangPrompt(state, ctx, name, anchorId, boomerangPreviousSummaries);
	}

	if (loopErrorState.hasError) {
		throw loopErrorState.error;
	}
}
