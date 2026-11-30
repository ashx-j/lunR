import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import type { SubagentOverride } from "./args.ts";
import type { ChainStep, ChainStepOrParallel } from "./chain-parser.ts";
import {
	type ExecutionErrorState,
	getCurrentModel,
	isParallelChainStep,
	notifyLoopCompletion,
	type PromptModelState,
	restoreAfterExecution,
	shouldDelegatePrompt,
	UNLIMITED_LOOP_CAP,
	updateLoopStatus,
	waitForTurnStart,
} from "./extension-state.ts";
import { didIterationMakeChanges, generateChainStepSummary, getIterationEntries } from "./loop-utils.ts";
import { notify } from "./notifications.ts";
import { refreshPrompts } from "./prompt-commands.ts";
import { buildPromptCommandDescription } from "./prompt-loader.ts";
import { executePromptStep } from "./prompt-step.ts";
import { executeSubagentPromptStep } from "./subagent-step.ts";

/** Runs chain steps (single and parallel) for /chain-prompts, /chain and chain templates, with an optional outer loop. */
export async function runSharedChainExecution(
	state: PromptModelState,
	steps: ChainStepOrParallel[],
	sharedArgs: string[],
	totalIterations: number | null,
	fresh: boolean,
	converge: boolean,
	shouldRestore: boolean,
	ctx: ExtensionCommandContext,
	subagentOverride?: SubagentOverride,
	cwdOverride?: string,
	chainContextEnabled = false,
	chainTemplateWorktree = false,
	cliWorktree = false,
) {
	const { pi } = state;
	let worktreeEnabled = chainTemplateWorktree || cliWorktree;
	if (worktreeEnabled && !steps.some(isParallelChainStep)) {
		notify(ctx, `--worktree ignored: chain has no parallel() steps`, "warning");
		worktreeEnabled = false;
	}
	const flattenChainSteps = (): ChainStep[] => {
		const flattened: ChainStep[] = [];
		for (const step of steps) {
			if (isParallelChainStep(step)) {
				flattened.push(...step.parallel);
			} else {
				flattened.push(step);
			}
		}
		return flattened;
	};

	const validateChainSteps = (): boolean => {
		const flattened = flattenChainSteps();
		const missingTemplates = flattened.filter((step) => !state.chainPrompts.has(step.name));
		if (missingTemplates.length > 0) {
			notify(ctx, `Templates not found: ${missingTemplates.map((step) => step.name).join(", ")}`, "error");
			return false;
		}

		for (const step of steps) {
			if (isParallelChainStep(step)) {
				for (const parallelStep of step.parallel) {
					if (parallelStep.loopCount !== undefined) {
						notify(ctx, `Step "${parallelStep.name}" in parallel() does not support per-task --loop.`, "error");
						return false;
					}
					if (parallelStep.withContext === true) {
						notify(
							ctx,
							`Step "${parallelStep.name}" in parallel() does not support per-task --with-context.`,
							"error",
						);
						return false;
					}
					const stepPrompt = state.chainPrompts.get(parallelStep.name);
					if (!stepPrompt) continue;
					if (stepPrompt.chain) {
						notify(
							ctx,
							`Step "${parallelStep.name}" is a chain template. Chain nesting is not supported.`,
							"error",
						);
						return false;
					}
					if (!shouldDelegatePrompt(stepPrompt, subagentOverride)) {
						notify(
							ctx,
							`Step "${parallelStep.name}" in parallel() must use delegated execution (subagent).`,
							"error",
						);
						return false;
					}
				}
				continue;
			}

			const stepPrompt = state.chainPrompts.get(step.name);
			if (!stepPrompt) continue;
			if (stepPrompt.chain) {
				notify(ctx, `Step "${step.name}" is a chain template. Chain nesting is not supported.`, "error");
				return false;
			}
		}

		return true;
	};

	if (!validateChainSteps()) return;

	const originalModel = getCurrentModel(state, ctx);
	const chainInheritedModel = originalModel;
	const originalThinking = pi.getThinkingLevel();
	let currentModel = originalModel;
	let currentThinking = originalThinking;
	state.chainActive = true;
	state.pendingSkillMessage = undefined;
	const effectiveMax = totalIterations ?? UNLIMITED_LOOP_CAP;
	const isUnlimited = totalIterations === null;
	const useConverge = converge;

	const anchorId = fresh ? ctx.sessionManager.getLeafId() : null;
	const chainStepNames = steps
		.map((step) =>
			isParallelChainStep(step) ? `parallel(${step.parallel.map((item) => item.name).join(", ")})` : step.name,
		)
		.join(" -> ");
	let completedIterations = 0;
	let converged = false;
	let chainErrorState: ExecutionErrorState = { hasError: false, error: undefined };
	let lastDelegatedText: string | undefined;
	let chainAborted = false;
	if (effectiveMax > 1) {
		state.loopState = { currentIteration: 1, totalIterations };
		state.accumulatedSummaries = [];
		updateLoopStatus(state, ctx);
	}

	try {
		for (let iteration = 0; iteration < effectiveMax; iteration++) {
			if (effectiveMax > 1) {
				state.loopState!.currentIteration = iteration + 1;
				updateLoopStatus(state, ctx);
				refreshPrompts(state, ctx.cwd, ctx);
				if (!validateChainSteps()) {
					chainAborted = true;
					break;
				}
			}

			const templates = steps.map((step) =>
				isParallelChainStep(step)
					? {
							kind: "parallel" as const,
							tasks: step.parallel.map((item) => ({
								name: item.name,
								args: item.args,
								prompt: {
									...state.chainPrompts.get(item.name)!,
									...(cwdOverride ? { cwd: cwdOverride } : {}),
								},
							})),
						}
					: {
							kind: "single" as const,
							singleStep: {
								prompt: {
									...state.chainPrompts.get(step.name)!,
									...(cwdOverride ? { cwd: cwdOverride } : {}),
								},
								stepArgs: step.args,
								stepLoop: step.loopCount !== undefined ? step.loopCount : 1,
								stepWithContext: step.withContext === true,
							},
						},
			);
			const chainStepSummaries: string[] = [];
			let aborted = false;
			let iterationChanged = false;
			let loopPrefix = "";
			if (effectiveMax > 1) {
				const label = totalIterations !== null ? `${iteration + 1}/${totalIterations}` : `${iteration + 1}`;
				loopPrefix = `Loop ${label}, `;
			}

			for (const [index, stepTemplate] of templates.entries()) {
				const stepNumber = index + 1;
				if (stepTemplate.kind === "parallel") {
					const stepNames = stepTemplate.tasks.map((task) => task.name).join(", ");
					const stepLabel = `parallel(${stepNames})`;
					notify(ctx, `${loopPrefix}Step ${stepNumber}/${templates.length}: parallel(${stepNames})`, "info");
					if (ctx.hasUI) {
						ctx.ui.setStatus(
							"prompt-chain",
							ctx.ui.theme.fg("warning", `step ${stepNumber}/${templates.length}: parallel(${stepNames})`),
						);
					}
					const stepStartId = ctx.sessionManager.getLeafId();
					let taskPreamble: string | undefined;
					const isForkedParallelContext = stepTemplate.tasks.some((task) => task.prompt.inheritContext === true);
					if (chainContextEnabled && !isForkedParallelContext && chainStepSummaries.length > 0) {
						taskPreamble = `[Previous chain steps]\n\n${chainStepSummaries.join("\n\n")}`;
					}

					let delegated;
					try {
						delegated = await executeSubagentPromptStep({
							pi,
							ctx,
							currentModel,
							override: subagentOverride,
							signal: ctx.signal,
							inheritedModel: chainInheritedModel,
							parallel: stepTemplate.tasks.map((task) => ({
								prompt: task.prompt,
								args: task.args.length > 0 ? task.args : sharedArgs,
							})),
							taskPreamble,
							worktree: worktreeEnabled,
						});
					} catch (error) {
						notify(ctx, error instanceof Error ? error.message : String(error), "error");
						aborted = true;
						break;
					}
					if (!delegated) {
						notify(ctx, "Parallel chain step was not delegated.", "error");
						aborted = true;
						break;
					}
					lastDelegatedText = delegated.text;

					currentModel = getCurrentModel(state, ctx);
					currentThinking = pi.getThinkingLevel();
					const stepEntries = getIterationEntries(ctx, stepStartId);
					if (delegated.changed) iterationChanged = true;
					chainStepSummaries.push(generateChainStepSummary(stepEntries, stepLabel, stepNumber));
					continue;
				}

				const singleStep = stepTemplate.singleStep;
				const stepLoopTotal = singleStep.stepLoop;
				const stepLoopMax = stepLoopTotal ?? UNLIMITED_LOOP_CAP;
				const isStepLooping = stepLoopMax > 1;
				const effectiveArgs = singleStep.stepArgs.length > 0 ? singleStep.stepArgs : sharedArgs;
				const shouldInjectSummary =
					shouldDelegatePrompt(singleStep.prompt, subagentOverride) &&
					singleStep.prompt.inheritContext !== true &&
					(chainContextEnabled || singleStep.stepWithContext === true);
				const outerLoopState = state.loopState ? { ...state.loopState } : null;
				const stepStartId = ctx.sessionManager.getLeafId();
				if (isStepLooping) {
					state.loopState = { currentIteration: 1, totalIterations: stepLoopTotal };
					updateLoopStatus(state, ctx);
				}

				try {
					for (let stepIteration = 0; stepIteration < stepLoopMax; stepIteration++) {
						if (isStepLooping) {
							state.loopState = { currentIteration: stepIteration + 1, totalIterations: stepLoopTotal };
							updateLoopStatus(state, ctx);
						}

						const iterSuffix = isStepLooping
							? stepLoopTotal !== null
								? ` (iter ${stepIteration + 1}/${stepLoopTotal})`
								: ` (iter ${stepIteration + 1})`
							: "";
						notify(
							ctx,
							`${loopPrefix}Step ${stepNumber}/${templates.length}: ${singleStep.prompt.name}${iterSuffix} ${buildPromptCommandDescription(singleStep.prompt)}`,
							"info",
						);
						if (ctx.hasUI) {
							ctx.ui.setStatus(
								"prompt-chain",
								ctx.ui.theme.fg("warning", `step ${stepNumber}/${templates.length}: ${singleStep.prompt.name}`),
							);
						}
						const taskPreamble =
							shouldInjectSummary && chainStepSummaries.length > 0
								? `[Previous chain steps]\n\n${chainStepSummaries.join("\n\n")}`
								: undefined;

						const stepLoopContext = isStepLooping
							? `Step ${stepNumber}/${templates.length}: ${singleStep.prompt.name}${iterSuffix}`
							: undefined;
						const stepIterationStartId = ctx.sessionManager.getLeafId();
						const stepResult = await executePromptStep(
							state,
							singleStep.prompt,
							effectiveArgs,
							ctx,
							currentModel,
							subagentOverride,
							chainInheritedModel,
							taskPreamble,
							stepLoopContext,
						);
						if (stepResult === "aborted") {
							chainAborted = true;
							aborted = true;
							break;
						}
						if (shouldDelegatePrompt(singleStep.prompt, subagentOverride)) {
							lastDelegatedText = stepResult.text;
						}

						currentModel = getCurrentModel(state, ctx);
						currentThinking = pi.getThinkingLevel();

						const stepIterationEntries = getIterationEntries(ctx, stepIterationStartId);
						const stepIterationChanged = didIterationMakeChanges(stepIterationEntries);
						if (isStepLooping && singleStep.prompt.converge !== false && !stepIterationChanged) {
							break;
						}
					}
				} finally {
					if (isStepLooping) {
						state.loopState = outerLoopState ? { ...outerLoopState } : null;
						updateLoopStatus(state, ctx);
					}
				}

				if (aborted) break;
				const stepEntries = getIterationEntries(ctx, stepStartId);
				if (didIterationMakeChanges(stepEntries)) iterationChanged = true;
				chainStepSummaries.push(generateChainStepSummary(stepEntries, singleStep.prompt.name, stepNumber));
			}

			if (aborted) {
				chainAborted = true;
				break;
			}
			completedIterations++;

			if (useConverge && (isUnlimited || effectiveMax > 1) && !iterationChanged) {
				converged = true;
				break;
			}

			if (anchorId && iteration < effectiveMax - 1) {
				state.freshCollapse = {
					targetId: anchorId,
					task: chainStepNames,
					iteration: iteration + 1,
					totalIterations,
				};
				const result = await ctx.navigateTree(anchorId, { summarize: true });
				state.freshCollapse = null;
				if (result.cancelled) {
					chainAborted = true;
					notify(ctx, "Loop cancelled", "warning");
					break;
				}
			}
		}
	} catch (error) {
		chainErrorState = { hasError: true, error };
	} finally {
		chainErrorState = await restoreAfterExecution(
			state,
			ctx,
			shouldRestore,
			originalModel,
			originalThinking,
			getCurrentModel(state, ctx),
			pi.getThinkingLevel(),
			chainErrorState,
			"chain",
		);

		state.pendingSkillMessage = undefined;
		state.chainActive = false;
		state.loopState = null;
		state.freshCollapse = null;
		state.boomerangCollapse = null;
		state.accumulatedSummaries = [];
		updateLoopStatus(state, ctx);
		if (ctx.hasUI) {
			ctx.ui.setStatus("prompt-chain", undefined);
		}

		if (!chainErrorState.hasError) {
			notifyLoopCompletion(ctx, completedIterations, totalIterations, effectiveMax, converged, true);
		}
	}

	if (lastDelegatedText && !chainErrorState.hasError && !chainAborted) {
		pi.sendUserMessage(`[Delegated chain complete: ${chainStepNames}]\n\n${lastDelegatedText}`);
		await waitForTurnStart(ctx);
		await ctx.waitForIdle();
	}

	if (chainErrorState.hasError) {
		throw chainErrorState.error;
	}
}
