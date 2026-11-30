import { getPromptResources } from "../../core/prompt-resource-bridge.ts";
import type { ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
	extractChainContextFlag,
	extractLoopCount,
	extractLoopFlags,
	extractSubagentOverride,
	extractWorktreeFlag,
	parseCommandArgs,
} from "./args.ts";
import { parseChainDeclaration, parseChainSteps } from "./chain-parser.ts";
import { runSharedChainExecution } from "./chain-run.ts";
import { runComparePrompt } from "./compare-prompt.ts";
import { getCurrentModel, shouldDelegatePrompt, waitForTurnStart, type PromptModelState } from "./extension-state.ts";
import { diagnosticsFingerprint, notify, summarizePromptDiagnostics } from "./notifications.ts";
import {
	buildPromptCommandDescription,
	expandCwdPath,
	loadPromptsWithModel,
	type PromptWithModel,
} from "./prompt-loader.ts";
import { collapseBoomerangPrompt, runPromptLoop } from "./prompt-loop.ts";
import { executePromptStep } from "./prompt-step.ts";

function registerPromptCommand(state: PromptModelState, name: string) {
	state.pi.registerCommand(name, {
		description: buildPromptCommandDescription(state.prompts.get(name)!),
		handler: async (args, ctx) => {
			await runPromptCommand(state, name, args, ctx);
		},
	});
}

/** Reloads prompt and chain templates and registers a command per prompt. Every command run starts with it, so edits apply without a restart. */
export function refreshPrompts(state: PromptModelState, cwd: string, ctx?: ExtensionContext) {
	const resources = getPromptResources(state.pi.events);
	const result = loadPromptsWithModel(cwd, false, resources);
	const chainResult = loadPromptsWithModel(cwd, true, resources);
	state.prompts = result.prompts;
	state.chainPrompts = chainResult.prompts;

	for (const name of state.prompts.keys()) {
		registerPromptCommand(state, name);
	}

	const summary = summarizePromptDiagnostics(result.diagnostics);
	const fingerprint = diagnosticsFingerprint(result.diagnostics);
	if (summary && fingerprint !== state.lastDiagnostics) {
		notify(ctx, summary, "warning");
	}
	state.lastDiagnostics = fingerprint;
}

/** Runs a command the run-prompt tool queued: `chain-prompts ...` or a prompt name with its arguments. */
export async function executeToolCommand(state: PromptModelState, command: string, ctx: ExtensionCommandContext) {
	const stripped = command.startsWith("/") ? command.slice(1) : command;
	const spaceIdx = stripped.indexOf(" ");
	const name = spaceIdx >= 0 ? stripped.slice(0, spaceIdx) : stripped;
	const args = spaceIdx >= 0 ? stripped.slice(spaceIdx + 1) : "";

	if (name === "chain-prompts") {
		await runChainCommand(state, args, ctx);
	} else {
		await runPromptCommand(state, name, args, ctx);
	}
}

/** Runs a prompt command: routes to compare, chain, loop or a single step by the prompt's fields and runtime flags. */
async function runPromptCommand(state: PromptModelState, name: string, args: string, ctx: ExtensionCommandContext) {
	const { pi } = state;
	state.storedCommandCtx = ctx;
	refreshPrompts(state, ctx.cwd, ctx);
	const prompt = state.prompts.get(name);
	if (!prompt) {
		notify(ctx, `Prompt "${name}" no longer exists`, "error");
		return;
	}

	const subagent = extractSubagentOverride(args);
	const runtimeCwd = subagent.cwd ? expandCwdPath(subagent.cwd) : undefined;
	if (subagent.cwd && !runtimeCwd) {
		notify(ctx, `Invalid --cwd path: must be absolute`, "error");
		return;
	}
	const argsWithoutSubagent = subagent.args;
	if (prompt.deterministic) {
		if (subagent.override || subagent.fork) {
			notify(ctx, `Deterministic prompts do not support runtime --subagent/--fork in v1`, "error");
			return;
		}
		if (extractLoopCount(argsWithoutSubagent)) {
			notify(ctx, `Deterministic prompts do not support runtime --loop in v1`, "error");
			return;
		}
	}

	const hasCompareLineup =
		prompt.workers !== undefined || prompt.reviewers !== undefined || prompt.finalApplier !== undefined;
	if (hasCompareLineup) {
		await runComparePrompt(pi, name, prompt, argsWithoutSubagent, ctx, getCurrentModel(state, ctx), {
			cwd: runtimeCwd,
			model: subagent.model,
			subagentOverride: subagent.override,
			fork: subagent.fork,
		});
		return;
	}

	if (prompt.chain) {
		if (subagent.model) notify(ctx, `--model is not supported on chain prompts (ignored)`, "warning");
		if (subagent.fork) notify(ctx, `--fork is not supported on chain prompts (ignored)`, "warning");
		const worktreeExtraction = extractWorktreeFlag(argsWithoutSubagent);
		const extracted = extractChainContextFlag(worktreeExtraction.args);
		const chainContextEnabled = extracted.chainContext || prompt.chainContext === "summary";
		const cliWorktree = worktreeExtraction.worktree;
		const loop = extractLoopCount(extracted.args);
		let totalIterations: number | null = prompt.loop !== undefined ? prompt.loop : 1;
		let fresh = false;
		let converge = true;
		let cleanedArgs = extracted.args;

		if (loop) {
			totalIterations = loop.loopCount;
			fresh = loop.fresh;
			converge = loop.converge;
			cleanedArgs = loop.args;
		} else if (prompt.loop !== undefined) {
			const flags = extractLoopFlags(extracted.args);
			fresh = flags.fresh;
			converge = flags.converge;
			cleanedArgs = flags.args;
		}

		const { steps, invalidSegments } = parseChainDeclaration(prompt.chain);
		if (invalidSegments.length > 0) {
			notify(ctx, `Invalid chain step: ${invalidSegments[0]}`, "error");
			return;
		}
		if (steps.length === 0) {
			notify(ctx, "No templates specified", "error");
			return;
		}

		const cwdOverride = runtimeCwd ?? prompt.cwd;
		await runSharedChainExecution(
			state,
			steps,
			parseCommandArgs(cleanedArgs),
			totalIterations,
			fresh || prompt.fresh === true,
			converge && prompt.converge !== false,
			prompt.restore,
			ctx,
			subagent.override,
			cwdOverride,
			chainContextEnabled,
			prompt.worktree === true,
			cliWorktree,
		);
		return;
	}

	const promptOverrides: Partial<Pick<PromptWithModel, "models" | "inheritContext">> = {
		...(subagent.model ? { models: [subagent.model] } : {}),
		...(subagent.fork ? { inheritContext: true } : {}),
	};

	const loop = extractLoopCount(argsWithoutSubagent);
	if (loop) {
		await runPromptLoop(
			state,
			name,
			loop.args,
			loop.loopCount,
			loop.fresh,
			loop.converge,
			ctx,
			subagent.override,
			runtimeCwd,
			promptOverrides,
		);
		return;
	}

	if (prompt.loop !== undefined) {
		const flags = extractLoopFlags(argsWithoutSubagent);
		await runPromptLoop(
			state,
			name,
			flags.args,
			prompt.loop,
			flags.fresh,
			flags.converge,
			ctx,
			subagent.override,
			runtimeCwd,
			promptOverrides,
		);
		return;
	}

	const effectivePrompt = {
		...prompt,
		...(runtimeCwd
			? {
					cwd: runtimeCwd,
					...(prompt.deterministic ? { deterministic: { ...prompt.deterministic, cwd: runtimeCwd } } : {}),
				}
			: {}),
		...promptOverrides,
	};
	const savedModel = getCurrentModel(state, ctx);
	const savedThinking = pi.getThinkingLevel();
	const isDelegatedPrompt = shouldDelegatePrompt(effectivePrompt, subagent.override);
	const promptTurnRestore =
		!isDelegatedPrompt && prompt.restore ? { originalModel: savedModel, originalThinking: savedThinking } : undefined;
	const boomerangTargetId = effectivePrompt.boomerang ? ctx.sessionManager.getLeafId() : null;
	const stepResult = await executePromptStep(
		state,
		effectivePrompt,
		parseCommandArgs(argsWithoutSubagent),
		ctx,
		savedModel,
		subagent.override,
		undefined,
		undefined,
		undefined,
		promptTurnRestore,
	);
	if (stepResult === "aborted") return;
	if (isDelegatedPrompt && stepResult.text) {
		pi.sendUserMessage(`[Delegated result: ${name}]\n\n${stepResult.text}`);
		await waitForTurnStart(ctx);
		await ctx.waitForIdle();
	}

	if (effectivePrompt.boomerang) {
		await collapseBoomerangPrompt(state, ctx, name, boomerangTargetId);
	}
}

// Strips the chain flags and parses the steps. Shared by the chain runner and the /chain lookup.
export function parseChainCommandArgs(args: string) {
	const subagent = extractSubagentOverride(args);
	const worktreeExtraction = extractWorktreeFlag(subagent.args);
	const extracted = extractChainContextFlag(worktreeExtraction.args);
	const loop = extractLoopCount(extracted.args);
	const cleanedArgs = loop ? loop.args : extracted.args;
	return { subagent, worktreeExtraction, extracted, loop, ...parseChainSteps(cleanedArgs) };
}

/** Runs /chain-prompts and template chains handed over by /chain. */
export async function runChainCommand(state: PromptModelState, args: string, ctx: ExtensionCommandContext) {
	state.storedCommandCtx = ctx;
	refreshPrompts(state, ctx.cwd, ctx);

	const { subagent, worktreeExtraction, extracted, loop, steps, sharedArgs, invalidSegments } =
		parseChainCommandArgs(args);
	const runtimeCwd = subagent.cwd ? expandCwdPath(subagent.cwd) : undefined;
	if (subagent.cwd && !runtimeCwd) {
		notify(ctx, `Invalid --cwd path: must be absolute`, "error");
		return;
	}
	if (invalidSegments.length > 0) {
		notify(ctx, `Invalid chain step: ${invalidSegments[0]}`, "error");
		return;
	}
	if (steps.length === 0) {
		notify(ctx, "No templates specified", "error");
		return;
	}

	await runSharedChainExecution(
		state,
		steps,
		sharedArgs,
		loop ? loop.loopCount : 1,
		loop?.fresh === true,
		loop?.converge ?? true,
		true,
		ctx,
		subagent.override,
		runtimeCwd,
		extracted.chainContext,
		false,
		worktreeExtraction.worktree,
	);
}
