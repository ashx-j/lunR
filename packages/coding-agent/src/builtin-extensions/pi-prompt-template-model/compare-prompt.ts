import { existsSync } from "node:fs";
import { resolve as resolvePath } from "node:path";
import type { Api, Model } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import {
	extractLineupOverrides,
	parseCommandArgs,
	substituteArgs,
	type LineupOverrideAction,
	type SubagentOverride,
} from "./args.ts";
import { waitForTurnStart } from "./extension-state.ts";
import { selectModelCandidate } from "./model-selection.ts";
import { notify } from "./notifications.ts";
import { renderPromptForResolvedModel } from "./prompt-execution.ts";
import { expandCwdPath, type DelegationLineupSlot, type PromptWithModel } from "./prompt-loader.ts";
import { executeSubagentPromptStep, type DelegatedPromptParallelResult } from "./subagent-step.ts";
import { DEFAULT_SUBAGENT_NAME } from "./subagent-runtime.ts";

const DEFAULT_COMPARE_REVIEWER_TASK = [
	"Review the worker variants and produce findings only.",
	"Required output:",
	"1. Summarize concrete strengths with patch/diff evidence, including worktree change summaries when present.",
	"2. Call out concrete correctness risks and regression risks.",
	"3. Extract cherry-pick ideas from non-winning variants.",
	"4. Do not rank variants or select a winner.",
	"5. Do not include manual apply commands.",
].join("\n");

const DEFAULT_COMPARE_FINAL_APPLIER_TASK = [
	"Apply the final implementation directly in the current repo.",
	"Required output:",
	"1. Pick the best single variant or synthesize/cherry-pick across variants.",
	"2. Apply changes directly on the current branch.",
	"3. Keep edits minimal and focused on the implementation task.",
	"4. Run obvious relevant verification when practical.",
	"5. Report changed files and verification commands run.",
].join("\n");

function cloneLineup(slots: DelegationLineupSlot[] | undefined): DelegationLineupSlot[] | undefined {
	return slots?.map((slot) => ({ ...slot }));
}

function expandLineupCounts(slots: DelegationLineupSlot[]): DelegationLineupSlot[] {
	const expanded: DelegationLineupSlot[] = [];
	for (const slot of slots) {
		const { count, ...concreteSlot } = slot;
		for (let index = 0; index < (count ?? 1); index++) {
			expanded.push({ ...concreteSlot });
		}
	}
	return expanded;
}

function applyLineupActions(
	defaultSlots: DelegationLineupSlot[] | undefined,
	actions: LineupOverrideAction[],
	target: "workers" | "reviewers",
): DelegationLineupSlot[] | undefined {
	let lineup = cloneLineup(defaultSlots);
	for (const action of actions) {
		if (action.target !== target) continue;
		const incoming = action.slots.map((slot) => ({ ...slot }));
		lineup = action.mode === "replace" ? incoming : [...(lineup ?? []), ...incoming];
	}
	return lineup;
}

function applyFinalApplierAction(
	defaultSlot: DelegationLineupSlot | undefined,
	actions: LineupOverrideAction[],
): DelegationLineupSlot | undefined {
	let slot = defaultSlot ? { ...defaultSlot } : undefined;
	for (const action of actions) {
		if (action.target !== "finalApplier") continue;
		slot = action.slots[0] ? { ...action.slots[0] } : undefined;
	}
	return slot;
}

async function resolveCompareBaseModel(
	prompt: PromptWithModel,
	currentModel: Model<Api> | undefined,
	ctx: ExtensionCommandContext,
	modelOverride?: string,
): Promise<Model<Api> | undefined> {
	const requestedModels = modelOverride ? [modelOverride] : prompt.models;
	if (requestedModels.length > 0) {
		const selected = await selectModelCandidate(requestedModels, currentModel, ctx.modelRegistry);
		if (!selected) {
			notify(ctx, `No available model from: ${requestedModels.join(", ")}`, "error");
			return undefined;
		}
		return selected.model;
	}
	if (currentModel) return currentModel;
	notify(ctx, `Prompt \`${prompt.name}\` requires an active model or a runtime --model override.`, "error");
	return undefined;
}

function resolveCompareCwd(raw: string, ctx: ExtensionCommandContext): string {
	return expandCwdPath(raw) ?? resolvePath(ctx.cwd, raw);
}

function normalizeLineupCwds(
	slots: DelegationLineupSlot[],
	defaultCwd: string,
	ctx: ExtensionCommandContext,
): DelegationLineupSlot[] | undefined {
	const normalized: DelegationLineupSlot[] = [];
	for (const slot of slots) {
		const slotCwd = slot.cwd ? resolveCompareCwd(slot.cwd, ctx) : defaultCwd;
		if (!existsSync(slotCwd)) {
			notify(ctx, `cwd directory does not exist: ${slotCwd}`, "error");
			return undefined;
		}
		normalized.push({
			...slot,
			cwd: slotCwd,
		});
	}
	return normalized;
}

function formatCompareSlotLabel(slot: DelegationLineupSlot, fallbackAgent: string): string {
	return slot.model ? `${fallbackAgent}, ${slot.model}` : fallbackAgent;
}

function renderComparePhaseResults(
	label: string,
	entries: Array<{ index: number; slot: DelegationLineupSlot; result: DelegatedPromptParallelResult }>,
): string {
	return entries
		.map(({ index, slot, result }) => {
			const body = result.text || "(no assistant text)";
			return `=== ${label} ${index + 1} (${formatCompareSlotLabel(slot, result.agent)}) ===\n${body}`;
		})
		.join("\n\n");
}

function formatPhaseFailureSummary(
	label: string,
	entries: Array<{ index: number; slot: DelegationLineupSlot; result: DelegatedPromptParallelResult }>,
): string | undefined {
	if (entries.length === 0) return undefined;
	return [
		`[${label} failures]`,
		...entries.map(
			({ index, slot, result }) =>
				`- ${label} ${index + 1} (${formatCompareSlotLabel(slot, result.agent)}): ${result.errorText || "unknown delegated error"}`,
		),
	].join("\n");
}

function extractSuccessfulWorktreeChanges(
	aggregateText: string | undefined,
	successfulIndexes: number[],
): string | undefined {
	if (!aggregateText) return undefined;
	const marker = "=== Worktree Changes ===";
	const markerIndex = aggregateText.indexOf(marker);
	if (markerIndex < 0) return undefined;
	const worktreeText = aggregateText.slice(markerIndex + marker.length).trim();
	if (!worktreeText) return undefined;
	const successfulTaskNumbers = new Set(successfulIndexes.map((index) => index + 1));
	const sections = worktreeText
		.split(/\n(?=--- Task \d+ \()/)
		.map((section) => section.trim())
		.filter(Boolean)
		.filter((section) => {
			const match = section.match(/^--- Task (\d+) \(/);
			return match ? successfulTaskNumbers.has(parseInt(match[1]!, 10)) : false;
		});
	if (sections.length === 0) return undefined;
	return `${marker}\n\n${sections.join("\n\n")}`;
}

function buildReviewerPreamble(sharedTask: string, workerAggregation: string, workerFailureSummary?: string): string {
	return [
		"[Original implementation task]",
		sharedTask,
		"",
		"[Worker outputs and worktree summaries]",
		workerAggregation,
		...(workerFailureSummary ? ["", workerFailureSummary] : []),
	].join("\n");
}

function buildFinalApplierPreamble(
	sharedTask: string,
	workerAggregation: string,
	workerFailureSummary?: string,
	reviewerAggregation?: string,
	reviewerFailureSummary?: string,
): string {
	return [
		"[Original implementation task]",
		sharedTask,
		"",
		"[Worker outputs and worktree summaries]",
		workerAggregation,
		...(workerFailureSummary ? ["", workerFailureSummary] : []),
		"",
		"[Reviewer findings]",
		reviewerAggregation ?? "All reviewer runs failed. Synthesize directly from the worker variants.",
		...(reviewerFailureSummary ? ["", reviewerFailureSummary] : []),
		"",
		"[Final apply instructions]",
		"Pick one winner or synthesize/cherry-pick from multiple variants, apply the final patch directly in the current repo, keep edits minimal, run obvious relevant verification when practical, and report changed files plus verification run.",
	].join("\n");
}

function buildLineupSlotTask(baseTask: string, slot: DelegationLineupSlot, taskArgs: string[]): string {
	const effectiveBaseTask = slot.task ? substituteArgs(slot.task, taskArgs) : baseTask;
	if (!slot.taskSuffix) return effectiveBaseTask;
	return `${effectiveBaseTask}\n\n${substituteArgs(slot.taskSuffix, taskArgs)}`;
}

function buildComparePrompt(
	base: PromptWithModel,
	options: {
		name: string;
		agent: string;
		task: string;
		model?: string;
		cwd: string;
		inheritContext?: boolean;
	},
): PromptWithModel {
	return {
		...base,
		name: options.name,
		content: options.task,
		models: options.model ? [options.model] : [],
		chain: undefined,
		chainContext: undefined,
		parallel: undefined,
		worktree: undefined,
		subagent: options.agent,
		inheritContext: options.inheritContext ? true : undefined,
		cwd: options.cwd,
		workers: undefined,
		reviewers: undefined,
		finalApplier: undefined,
	};
}

/**
 * Runs a prompt with a workers/reviewers/finalApplier lineup: parallel workers, parallel reviewers
 * of their output, then an optional final applier, each phase as delegated subagent runs.
 */
export async function runComparePrompt(
	pi: ExtensionAPI,
	name: string,
	prompt: PromptWithModel,
	args: string,
	ctx: ExtensionCommandContext,
	currentModel: Model<Api> | undefined,
	runtime: { cwd?: string; model?: string; subagentOverride?: SubagentOverride; fork?: boolean },
) {
	if (runtime.subagentOverride) {
		notify(ctx, `--subagent is not supported for compare prompts (ignored)`, "warning");
	}
	if (runtime.fork) {
		notify(ctx, `--fork is not supported for compare prompts (ignored)`, "warning");
	}

	const lineupExtraction = extractLineupOverrides(args);
	if (lineupExtraction.errors.length > 0) {
		for (const error of lineupExtraction.errors) {
			notify(ctx, error, "error");
		}
		return;
	}

	let taskArgs = parseCommandArgs(lineupExtraction.args);
	let compareCwd = runtime.cwd ?? prompt.cwd ?? ctx.cwd;
	if (name === "parallel-patch-compare-at-path") {
		if (taskArgs.length === 0) {
			notify(ctx, "parallel-patch-compare-at-path requires a repo path as the first argument.", "error");
			return;
		}
		if (runtime.cwd) {
			notify(ctx, "--cwd is ignored for parallel-patch-compare-at-path (using first positional path).", "warning");
		}
		compareCwd = resolveCompareCwd(taskArgs[0]!, ctx);
		taskArgs = taskArgs.slice(1);
		if (taskArgs.length === 0) {
			notify(ctx, "parallel-patch-compare-at-path requires an implementation task after the repo path.", "error");
			return;
		}
	}

	if (!existsSync(compareCwd)) {
		notify(ctx, `cwd directory does not exist: ${compareCwd}`, "error");
		return;
	}

	const baseModel = await resolveCompareBaseModel(prompt, currentModel, ctx, runtime.model);
	if (!baseModel) return;

	const rendered = renderPromptForResolvedModel(prompt, taskArgs, baseModel);
	if (rendered.warning) notify(ctx, rendered.warning, "warning");
	if (rendered.empty || !rendered.content) {
		notify(ctx, rendered.empty ?? `Prompt \`${prompt.name}\` rendered to an empty message.`, "error");
		return;
	}
	const sharedTask = rendered.content;

	const requestedWorkers = applyLineupActions(prompt.workers, lineupExtraction.actions, "workers") ?? [];
	const requestedReviewers = applyLineupActions(prompt.reviewers, lineupExtraction.actions, "reviewers") ?? [];
	const requestedFinalApplier = applyFinalApplierAction(prompt.finalApplier, lineupExtraction.actions);
	if (requestedFinalApplier && prompt.worktree !== true) {
		notify(ctx, "Compare prompts with finalApplier require worktree: true.", "error");
		return;
	}

	const workerSlots = expandLineupCounts(
		requestedWorkers.length > 0 ? requestedWorkers : [{ agent: DEFAULT_SUBAGENT_NAME }],
	);
	const reviewerSlots = expandLineupCounts(
		requestedReviewers.length > 0 ? requestedReviewers : [{ agent: "reviewer" }],
	);

	const normalizedWorkers = normalizeLineupCwds(workerSlots, compareCwd, ctx);
	if (!normalizedWorkers) return;
	const normalizedReviewers = normalizeLineupCwds(reviewerSlots, compareCwd, ctx);
	if (!normalizedReviewers) return;
	const normalizedFinalApplier = requestedFinalApplier
		? {
				...requestedFinalApplier,
				cwd: compareCwd,
			}
		: undefined;

	if (prompt.worktree === true) {
		const uniqueWorkerCwds = new Set(normalizedWorkers.map((slot) => slot.cwd));
		if (uniqueWorkerCwds.size > 1) {
			notify(ctx, "worktree compare runs require all worker slots to use the same cwd.", "error");
			return;
		}
	}

	try {
		const workerResult = await executeSubagentPromptStep({
			pi,
			ctx,
			currentModel: baseModel,
			signal: ctx.signal,
			worktree: prompt.worktree === true,
			allowPartialFailures: true,
			parallel: normalizedWorkers.map((slot, index) => ({
				prompt: buildComparePrompt(prompt, {
					name: `${prompt.name}-worker-${index + 1}`,
					agent: slot.agent,
					task: buildLineupSlotTask(sharedTask, slot, taskArgs),
					model: slot.model,
					cwd: slot.cwd!,
					inheritContext: true,
				}),
				args: [],
			})),
		});
		const workerPairs = (workerResult?.parallelResults ?? []).map((result, index) => ({
			index,
			slot: normalizedWorkers[index]!,
			result,
		}));
		if (!workerResult || workerPairs.length === 0) return;
		const successfulWorkers = workerPairs.filter((entry) => !entry.result.isError);
		const failedWorkers = workerPairs.filter((entry) => entry.result.isError);
		if (successfulWorkers.length === 0) {
			notify(ctx, `Compare worker phase failed: all worker slots failed.`, "error");
			return;
		}
		const successfulWorkerText = [
			renderComparePhaseResults("Worker", successfulWorkers),
			extractSuccessfulWorktreeChanges(
				workerResult.text,
				successfulWorkers.map((entry) => entry.index),
			),
		]
			.filter((value): value is string => Boolean(value))
			.join("\n\n");
		const workerFailureSummary = formatPhaseFailureSummary("Worker", failedWorkers);

		const reviewerPreamble = buildReviewerPreamble(sharedTask, successfulWorkerText, workerFailureSummary);
		const reviewerResult = await executeSubagentPromptStep({
			pi,
			ctx,
			currentModel: baseModel,
			signal: ctx.signal,
			taskPreamble: reviewerPreamble,
			allowPartialFailures: true,
			parallel: normalizedReviewers.map((slot, index) => ({
				prompt: buildComparePrompt(prompt, {
					name: `${prompt.name}-reviewer-${index + 1}`,
					agent: slot.agent,
					task: buildLineupSlotTask(DEFAULT_COMPARE_REVIEWER_TASK, slot, taskArgs),
					model: slot.model,
					cwd: slot.cwd!,
					inheritContext: false,
				}),
				args: [],
			})),
		});
		const reviewerPairs = (reviewerResult?.parallelResults ?? []).map((result, index) => ({
			index,
			slot: normalizedReviewers[index]!,
			result,
		}));
		if (reviewerPairs.length === 0) return;
		const successfulReviewers = reviewerPairs.filter((entry) => !entry.result.isError);
		const failedReviewers = reviewerPairs.filter((entry) => entry.result.isError);
		const successfulReviewerText =
			successfulReviewers.length > 0 ? renderComparePhaseResults("Reviewer", successfulReviewers) : undefined;
		const reviewerFailureSummary = formatPhaseFailureSummary("Reviewer", failedReviewers);

		if (!normalizedFinalApplier) {
			if (!successfulReviewerText) {
				notify(ctx, `Compare reviewer phase failed: all reviewer slots failed.`, "error");
				return;
			}
			const finalText = reviewerFailureSummary
				? `${successfulReviewerText}\n\n${reviewerFailureSummary}`
				: successfulReviewerText;
			pi.sendUserMessage(`[Compare review complete: ${name}]\n\n${finalText}`);
			await waitForTurnStart(ctx);
			await ctx.waitForIdle();
			return;
		}

		const finalResult = await executeSubagentPromptStep({
			pi,
			ctx,
			currentModel: baseModel,
			signal: ctx.signal,
			taskPreamble: buildFinalApplierPreamble(
				sharedTask,
				successfulWorkerText,
				workerFailureSummary,
				successfulReviewerText,
				reviewerFailureSummary,
			),
			prompt: buildComparePrompt(prompt, {
				name: `${prompt.name}-final-applier`,
				agent: normalizedFinalApplier.agent,
				task: buildLineupSlotTask(DEFAULT_COMPARE_FINAL_APPLIER_TASK, normalizedFinalApplier, taskArgs),
				model: normalizedFinalApplier.model,
				cwd: compareCwd,
				inheritContext: false,
			}),
			args: [],
		});
		if (!finalResult?.text) return;
		pi.sendUserMessage(`[Compare apply complete: ${name}]\n\n${finalResult.text}`);
		await waitForTurnStart(ctx);
		await ctx.waitForIdle();
	} catch (error) {
		notify(ctx, error instanceof Error ? error.message : String(error), "error");
	}
}
