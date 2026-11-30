import type { Api, Model } from "@earendil-works/pi-ai";
import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import type { SubagentOverride } from "./args.ts";
import {
	PROMPT_TEMPLATE_DETERMINISTIC_COMPLETION_MESSAGE_TYPE,
	PROMPT_TEMPLATE_DETERMINISTIC_MESSAGE_TYPE,
	buildDeterministicPreamble,
	runDeterministicStep,
	shouldHandoffToLlm,
} from "./deterministic-step.ts";
import {
	getCurrentModel,
	sameModel,
	shouldDelegatePrompt,
	waitForTurnStart,
	type PromptModelState,
	type PromptTurnRestore,
} from "./extension-state.ts";
import { didIterationMakeChanges, getIterationEntries, wasIterationAborted } from "./loop-utils.ts";
import { notify } from "./notifications.ts";
import { preparePromptExecution } from "./prompt-execution.ts";
import type { PromptWithModel } from "./prompt-loader.ts";
import { resolveSkillMessage } from "./skill-message.ts";
import { executeSubagentPromptStep } from "./subagent-step.ts";

interface PromptStepResult {
	changed: boolean;
	text?: string;
}

/**
 * Runs one prompt: its deterministic step, then either a delegated subagent run or a turn on the
 * prompt's model in this session. Single prompts, loop iterations and chain steps all go through it.
 */
export async function executePromptStep(
	state: PromptModelState,
	prompt: PromptWithModel,
	args: string[],
	ctx: ExtensionCommandContext,
	currentModel: Model<Api> | undefined,
	override?: SubagentOverride,
	inheritedModel?: Model<Api>,
	taskPreamble?: string,
	loopContext?: string,
	promptTurnRestore?: PromptTurnRestore,
): Promise<PromptStepResult | "aborted"> {
	const { pi } = state;
	let deterministicPreamble: string | undefined;
	if (prompt.deterministic) {
		try {
			const deterministicResult = await runDeterministicStep(prompt, prompt.deterministic, ctx.cwd);
			const deterministicPreambleText = buildDeterministicPreamble(deterministicResult);
			pi.sendMessage({
				customType: PROMPT_TEMPLATE_DETERMINISTIC_MESSAGE_TYPE,
				content: deterministicPreambleText,
				display: true,
				details: deterministicResult,
			});
			if (!shouldHandoffToLlm(prompt.deterministic, deterministicResult)) {
				pi.sendMessage({
					customType: PROMPT_TEMPLATE_DETERMINISTIC_COMPLETION_MESSAGE_TYPE,
					content: `[Deterministic complete: ${prompt.name}]`,
					display: true,
					details: {
						promptName: prompt.name,
						exitCode: deterministicResult.exitCode,
						timedOut: deterministicResult.timedOut,
						status: deterministicResult.exitCode === 0 ? "succeeded" : "failed",
					},
				});
				return { changed: false };
			}
			deterministicPreamble = deterministicPreambleText;
		} catch (error) {
			notify(ctx, `Deterministic step failed: ${error instanceof Error ? error.message : String(error)}`, "error");
			return "aborted";
		}
	}

	const combinedTaskPreamble = [taskPreamble, deterministicPreamble].filter(Boolean).join("\n\n");

	if (shouldDelegatePrompt(prompt, override)) {
		try {
			const delegated =
				prompt.parallel && prompt.parallel > 1
					? await executeSubagentPromptStep({
							pi,
							ctx,
							currentModel,
							override,
							signal: ctx.signal,
							inheritedModel,
							taskPreamble: combinedTaskPreamble || undefined,
							parallel: Array.from({ length: prompt.parallel }, (_, index) => ({
								prompt,
								args,
								taskPrefix: `[Parallel subagent ${index + 1}/${prompt.parallel}]`,
							})),
							worktree: prompt.worktree === true,
						})
					: await executeSubagentPromptStep({
							pi,
							prompt,
							args,
							ctx,
							currentModel,
							override,
							signal: ctx.signal,
							inheritedModel,
							taskPreamble: combinedTaskPreamble || undefined,
						});
			if (!delegated) {
				notify(ctx, `Prompt \`${prompt.name}\` is not configured for delegated execution.`, "error");
				return "aborted";
			}
			return { changed: delegated.changed, text: delegated.text };
		} catch (error) {
			notify(ctx, error instanceof Error ? error.message : String(error), "error");
			return { changed: false };
		}
	}

	const prepared =
		inheritedModel === undefined
			? await preparePromptExecution(prompt, args, currentModel, ctx.modelRegistry)
			: await preparePromptExecution(prompt, args, currentModel, ctx.modelRegistry, { inheritedModel });
	if (!prepared) {
		notify(ctx, `No available model from: ${prompt.models.join(", ")}`, "error");
		return "aborted";
	}
	if ("message" in prepared) {
		if (prepared.warning) notify(ctx, prepared.warning, "warning");
		notify(ctx, prepared.message, "error");
		return "aborted";
	}
	if (prepared.warning) {
		notify(ctx, prepared.warning, "warning");
	}

	const skillResolution = resolveSkillMessage(pi, prompt.skill, ctx.cwd);
	if (skillResolution.kind === "error") {
		notify(ctx, skillResolution.error, "error");
		return "aborted";
	}

	if (!prepared.selectedModel.alreadyActive) {
		const switched = await pi.setModel(prepared.selectedModel.model);
		if (!switched) {
			notify(
				ctx,
				`Failed to switch to model ${prepared.selectedModel.model.provider}/${prepared.selectedModel.model.id}`,
				"error",
			);
			return "aborted";
		}
		state.runtimeModel = prepared.selectedModel.model;
	}

	if (prompt.thinking) {
		pi.setThinkingLevel(prompt.thinking);
	}
	state.pendingSkillMessage = skillResolution.kind === "ready" ? skillResolution.message : undefined;

	if (promptTurnRestore) {
		const currentModel = getCurrentModel(state, ctx);
		if (
			promptTurnRestore.originalModel &&
			currentModel &&
			!sameModel(promptTurnRestore.originalModel, currentModel)
		) {
			state.previousModel = promptTurnRestore.originalModel;
			state.previousThinking = promptTurnRestore.originalThinking;
		}
		if (
			prompt.thinking &&
			state.previousThinking === undefined &&
			prompt.thinking !== promptTurnRestore.originalThinking
		) {
			state.previousThinking = promptTurnRestore.originalThinking;
		}
	}

	const startId = ctx.sessionManager.getLeafId();
	const effectiveContent = combinedTaskPreamble ? `${combinedTaskPreamble}\n\n${prepared.content}` : prepared.content;
	const content = loopContext ? `[${loopContext}]\n\n${effectiveContent}` : effectiveContent;
	pi.sendUserMessage(content);
	await waitForTurnStart(ctx);
	await ctx.waitForIdle();

	const entries = getIterationEntries(ctx, startId);
	if (wasIterationAborted(entries)) return "aborted";
	return { changed: didIterationMakeChanges(entries) };
}
