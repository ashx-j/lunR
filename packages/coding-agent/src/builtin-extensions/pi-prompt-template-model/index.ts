import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { bindPromptTemplateChains } from "../../core/prompt-chain-bridge.ts";
import { renderDeterministicCompletion, renderDeterministicResult } from "./deterministic-renderer.ts";
import {
	PROMPT_TEMPLATE_DETERMINISTIC_COMPLETION_MESSAGE_TYPE,
	PROMPT_TEMPLATE_DETERMINISTIC_MESSAGE_TYPE,
} from "./deterministic-step.ts";
import { isParallelChainStep, type PromptModelState } from "./extension-state.ts";
import { executeToolCommand, parseChainCommandArgs, refreshPrompts, runChainCommand } from "./prompt-commands.ts";
import { registerSessionHooks } from "./session-hooks.ts";
import { renderSkillLoaded, type SkillLoadedDetails } from "./skill-loaded-renderer.ts";
import { renderDelegatedSubagentResult } from "./subagent-renderer.ts";
import { PROMPT_TEMPLATE_SUBAGENT_MESSAGE_TYPE } from "./subagent-runtime.ts";
import { createToolManager } from "./tool-manager.ts";

// The commands, runners and hooks live in sibling files and take this factory's PromptModelState.
export default function promptModelExtension(pi: ExtensionAPI) {
	const state: PromptModelState = {
		pi,
		prompts: new Map(),
		chainPrompts: new Map(),
		previousModel: undefined,
		previousThinking: undefined,
		pendingSkillMessage: undefined,
		runtimeModel: undefined,
		chainActive: false,
		loopState: null,
		freshCollapse: null,
		boomerangCollapse: null,
		accumulatedSummaries: [],
		lastDiagnostics: "",
		storedCommandCtx: null,
	};

	const toolManager = createToolManager(pi, {
		isActive: () => !!(state.loopState || state.chainActive),
		getStoredCtx: () => state.storedCommandCtx,
		setStoredCtx: (ctx) => {
			state.storedCommandCtx = ctx;
		},
		executeCommand: (command, ctx) => executeToolCommand(state, command, ctx),
	});

	pi.registerMessageRenderer<SkillLoadedDetails>("skill-loaded", renderSkillLoaded);
	pi.registerMessageRenderer(PROMPT_TEMPLATE_SUBAGENT_MESSAGE_TYPE, renderDelegatedSubagentResult);
	pi.registerMessageRenderer(PROMPT_TEMPLATE_DETERMINISTIC_MESSAGE_TYPE, renderDeterministicResult);
	pi.registerMessageRenderer(PROMPT_TEMPLATE_DETERMINISTIC_COMPLETION_MESSAGE_TYPE, renderDeterministicCompletion);

	registerSessionHooks(state, toolManager);

	if (toolManager.isEnabled()) toolManager.ensureRegistered();

	// lunr: /chain (pi-subagents) runs template chains through this bridge when every step names a
	// chain template. /chain-prompts stays a hidden alias for one release.
	bindPromptTemplateChains(pi.events, {
		matches(args, ctx) {
			refreshPrompts(state, ctx.cwd, ctx);
			const { steps, invalidSegments } = parseChainCommandArgs(args);
			if (steps.length === 0 || invalidSegments.length > 0) return false;
			return steps
				.flatMap((step) => (isParallelChainStep(step) ? step.parallel : [step]))
				.every((step) => state.chainPrompts.has(step.name));
		},
		run: (args, ctx) => runChainCommand(state, args, ctx),
	});

	pi.registerCommand("chain-prompts", {
		description: "Chain prompt templates sequentially: /chain-prompts analyze -> fix [--loop N] [--chain-context]",
		hidden: true,
		handler: async (args, ctx) => {
			await runChainCommand(state, args, ctx);
		},
	});
	toolManager.registerCommand();
}
