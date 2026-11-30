import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { parseFrontmatter } from "../agents/frontmatter.ts";
import type { SubagentParamsLike } from "../runs/foreground/subagent-executor.ts";
import type { ChainStep } from "../shared/settings.ts";
import { getAgentDir, getProjectConfigDir } from "../shared/utils.ts";

interface PromptWorkflow {
	name: string;
	description: string;
	body: string;
	filePath: string;
	childDescription: string;
	permissions: "full" | "read-only";
	tier: "light" | "standard" | "heavy";
	skill?: string | string[] | false;
	cwd?: string;
	worktree?: boolean;
	chain?: string;
}

type PromptWorkflowRunner = (params: SubagentParamsLike, ctx: ExtensionContext) => Promise<void>;

// Label for the workflow list message; the TUI shows it as [subagent-prompt-workflows].
const PROMPT_WORKFLOWS_MESSAGE_TYPE = "subagent-prompt-workflows";

const RESERVED_COMMAND_NAMES = new Set([
	"chain-prompts",
	"chain-workflows",
	"prompt-workflow",
	"run",
	"chain",
	"parallel",
	"subagents-doctor",
]);

function packagePromptsDir(): string {
	return path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "prompts");
}

function promptDirs(cwd: string): string[] {
	return [packagePromptsDir(), path.join(getAgentDir(), "prompts"), path.join(getProjectConfigDir(cwd), "prompts")];
}

function readPromptFiles(cwd: string): string[] {
	const files: string[] = [];
	for (const dir of promptDirs(cwd)) {
		let entries: fs.Dirent[];
		try {
			entries = fs.readdirSync(dir, { withFileTypes: true });
		} catch {
			continue;
		}
		for (const entry of entries) {
			if (entry.isFile() && entry.name.endsWith(".md")) files.push(path.join(dir, entry.name));
		}
	}
	return files;
}

function firstNonEmptyLine(value: string): string {
	return (
		value
			.split(/\r?\n/)
			.map((line) => line.trim())
			.find(Boolean) ?? "Prompt workflow"
	);
}

function stringField(frontmatter: Record<string, string>, key: string): string | undefined {
	const value = frontmatter[key]?.trim();
	return value ? value : undefined;
}

function booleanField(frontmatter: Record<string, string>, key: string): boolean | undefined {
	const value = frontmatter[key]?.trim().toLowerCase();
	if (value === "true" || value === "yes" || value === "1") return true;
	if (value === "false" || value === "no" || value === "0") return false;
	return undefined;
}

function parseSkill(value: string | undefined): string | string[] | false | undefined {
	if (!value) return undefined;
	if (value === "false") return false;
	const parts = value
		.split(",")
		.map((part) => part.trim())
		.filter(Boolean);
	return parts.length > 1 ? parts : parts[0];
}

function loadPromptWorkflow(filePath: string): PromptWorkflow | undefined {
	const content = fs.readFileSync(filePath, "utf-8");
	const { frontmatter, body } = parseFrontmatter(content);
	const name = path.basename(filePath, ".md");
	if (!name || RESERVED_COMMAND_NAMES.has(name)) return undefined;
	const tierValue = stringField(frontmatter, "tier");
	if (tierValue !== "light" && tierValue !== "standard" && tierValue !== "heavy") return undefined;
	const skill = parseSkill(stringField(frontmatter, "skill"));
	const cwd = stringField(frontmatter, "cwd");
	const chain = stringField(frontmatter, "chain");
	return {
		name,
		description: stringField(frontmatter, "description") ?? firstNonEmptyLine(body),
		body,
		filePath,
		childDescription: stringField(frontmatter, "child-description") ?? name,
		permissions: stringField(frontmatter, "permissions") === "read-only" ? "read-only" : "full",
		tier: tierValue,
		...(skill !== undefined ? { skill } : {}),
		...(cwd ? { cwd } : {}),
		...(booleanField(frontmatter, "worktree") === true ? { worktree: true } : {}),
		...(chain ? { chain } : {}),
	};
}

export function discoverPromptWorkflows(cwd: string): PromptWorkflow[] {
	const workflows = new Map<string, PromptWorkflow>();
	for (const file of readPromptFiles(cwd)) {
		const workflow = loadPromptWorkflow(file);
		if (workflow) workflows.set(workflow.name, workflow);
	}
	return [...workflows.values()].sort((a, b) => a.name.localeCompare(b.name));
}

function shellWords(input: string): string[] {
	const words: string[] = [];
	let current = "";
	let quote: "'" | '"' | undefined;
	let escaped = false;
	for (const ch of input) {
		if (escaped) {
			current += ch;
			escaped = false;
			continue;
		}
		if (ch === "\\") {
			escaped = true;
			continue;
		}
		if (quote) {
			if (ch === quote) quote = undefined;
			else current += ch;
			continue;
		}
		if (ch === "'" || ch === '"') {
			quote = ch;
			continue;
		}
		if (/\s/.test(ch)) {
			if (current) {
				words.push(current);
				current = "";
			}
			continue;
		}
		current += ch;
	}
	if (current) words.push(current);
	return words;
}

function substituteArgs(template: string, args: string[]): string {
	const all = args.join(" ");
	return template
		.replace(/\$ARGUMENTS/g, all)
		.replace(/\$@/g, all)
		.replace(
			/\$\{(\d+):-([^}]*)\}/g,
			(_match, index: string, fallback: string) => args[Number(index) - 1] || fallback,
		)
		.replace(/\$(\d+)/g, (_match, index: string) => args[Number(index) - 1] ?? "");
}

export function parseRuntimeOptions(words: string[]): {
	args: string[];
	descriptionOverride?: string;
	permissions?: "full" | "read-only";
	worktree?: boolean;
	async?: boolean;
} {
	const args: string[] = [];
	let descriptionOverride: string | undefined;
	let permissions: "full" | "read-only" | undefined;
	let worktree = false;
	let async: boolean | undefined;
	for (let i = 0; i < words.length; i++) {
		const word = words[i]!;
		if (word === "--read-only") {
			permissions = "read-only";
			continue;
		}
		if (word === "--full") {
			permissions = "full";
			continue;
		}
		if (word === "--worktree") {
			worktree = true;
			continue;
		}
		if (word === "--bg" || word === "--async") {
			async = true;
			continue;
		}
		if (word === "--fg" || word === "--foreground") {
			async = false;
			continue;
		}
		if (word === "--description") {
			descriptionOverride = words[++i];
			continue;
		}
		const eq = word.match(/^--description(?:=|:)(.+)$/);
		if (eq) {
			descriptionOverride = eq[1];
			continue;
		}
		args.push(word);
	}
	return { args, descriptionOverride, permissions, worktree, async };
}

function splitChainDeclaration(input: string): { declaration: string; argsText: string } {
	const delimiter = input.indexOf(" -- ");
	if (delimiter === -1) return { declaration: input.trim(), argsText: "" };
	return { declaration: input.slice(0, delimiter).trim(), argsText: input.slice(delimiter + 4).trim() };
}

function splitPromptChain(input: string): string[] {
	return input
		.split(" -> ")
		.map((part) => part.trim())
		.filter(Boolean);
}

function workflowParams(
	workflow: PromptWorkflow,
	args: string[],
	runtime: ReturnType<typeof parseRuntimeOptions>,
): SubagentParamsLike & { skill?: PromptWorkflow["skill"] } {
	const task = substituteArgs(workflow.body, args).trim();
	return {
		task,
		description: runtime.descriptionOverride ?? workflow.childDescription,
		permissions: runtime.permissions ?? workflow.permissions,
		tier: workflow.tier,
		clarify: false,
		...(workflow.skill !== undefined ? { skill: workflow.skill } : {}),
		...(workflow.cwd ? { cwd: workflow.cwd } : {}),
		...(runtime.worktree || workflow.worktree ? { worktree: true } : {}),
		...(runtime.async !== undefined ? { async: runtime.async } : {}),
	};
}

function workflowChainStep(
	workflow: PromptWorkflow,
	args: string[],
	runtime: ReturnType<typeof parseRuntimeOptions>,
): ChainStep {
	const params = workflowParams(workflow, args, runtime);
	return {
		description: params.description ?? workflow.childDescription,
		permissions: params.permissions ?? workflow.permissions,
		tier: params.tier,
		task: params.task,
		...(params.skill !== undefined ? { skill: params.skill } : {}),
		...(params.cwd ? { cwd: params.cwd } : {}),
	};
}

function findWorkflow(workflows: PromptWorkflow[], name: string): PromptWorkflow | undefined {
	return workflows.find((workflow) => workflow.name === name);
}

function formatWorkflowList(workflows: PromptWorkflow[]): string {
	if (workflows.length === 0) return "No prompt workflows found in package, user, or project prompts.";
	return [
		"Prompt workflows:",
		...workflows.map((workflow) => `- ${workflow.name}: ${workflow.description} (${workflow.filePath})`),
	].join("\n");
}

export function registerPromptWorkflowCommands(input: { pi: ExtensionAPI; run: PromptWorkflowRunner }): void {
	const { pi, run } = input;

	pi.registerCommand("prompt-workflow", {
		description: "Run a prompt template through lunR subagents: /prompt-workflow <name> [args]",
		handler: async (rawArgs, ctx) => {
			const words = shellWords(rawArgs);
			const name = words.shift();
			const workflows = discoverPromptWorkflows(ctx.cwd);
			if (!name || name === "list") {
				pi.sendMessage({
					customType: PROMPT_WORKFLOWS_MESSAGE_TYPE,
					content: formatWorkflowList(workflows),
					display: true,
				});
				return;
			}
			const workflow = findWorkflow(workflows, name);
			if (!workflow) {
				ctx.ui.notify(`Unknown prompt workflow: ${name}`, "error");
				return;
			}
			const runtime = parseRuntimeOptions(words);
			try {
				if (workflow.chain) {
					const chainNames = splitPromptChain(workflow.chain);
					const chain = chainNames.map((stepName) => {
						const step = findWorkflow(workflows, stepName);
						if (!step) throw new Error(`Unknown prompt workflow in chain '${workflow.name}': ${stepName}`);
						return workflowChainStep(step, runtime.args, runtime);
					});
					await run(
						{
							chain,
							task: runtime.args.join(" "),
							clarify: false,
							...(runtime.async !== undefined ? { async: runtime.async } : {}),
						},
						ctx,
					);
					return;
				}
				await run(workflowParams(workflow, runtime.args, runtime), ctx);
			} catch (error) {
				ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
			}
		},
	});

	pi.registerCommand("chain-workflows", {
		description: "Run prompt workflows as a native subagent chain: /chain-workflows analyze -> fix -- args",
		hidden: true,
		handler: (rawArgs, ctx) => runWorkflowChain(pi, run, rawArgs, ctx),
	});
}

/**
 * Runs `analyze -> fix -- args` as a native subagent chain of prompt workflows. Used by `/chain` when
 * every step names a workflow, and by the hidden `/chain-workflows` alias.
 */
export async function runWorkflowChain(
	pi: ExtensionAPI,
	run: PromptWorkflowRunner,
	rawArgs: string,
	ctx: ExtensionContext,
): Promise<void> {
	const { declaration, argsText } = splitChainDeclaration(rawArgs);
	const workflows = discoverPromptWorkflows(ctx.cwd);
	if (!declaration || declaration === "list") {
		pi.sendMessage({
			customType: PROMPT_WORKFLOWS_MESSAGE_TYPE,
			content: formatWorkflowList(workflows),
			display: true,
		});
		return;
	}
	const runtime = parseRuntimeOptions(shellWords(argsText));
	const names = splitPromptChain(declaration);
	if (names.length === 0) {
		ctx.ui.notify("Usage: /chain prompt-a -> prompt-b -- args", "error");
		return;
	}
	try {
		const chain = names.map((name) => {
			const workflow = findWorkflow(workflows, name);
			if (!workflow) throw new Error(`Unknown prompt workflow: ${name}`);
			return workflowChainStep(workflow, runtime.args, runtime);
		});
		await run(
			{
				chain,
				task: runtime.args.join(" "),
				clarify: false,
				...(runtime.async !== undefined ? { async: runtime.async } : {}),
			},
			ctx,
		);
	} catch (error) {
		ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
	}
}

export type ChainRoute = "task" | "workflow" | "template";

/**
 * Picks the engine for `/chain <args>` from the argument shape:
 * - Task chain when the first token carries inline config (`scout[tier=light]`) or opens a parallel
 *   group `(`. Every valid task chain has one of these, so a task step named like a workflow or
 *   template can never be rerouted.
 * - Workflow chain when each ` -> ` step before ` -- ` is a single workflow name.
 * - Template chain when every step names a chain prompt template (`isTemplateChain`).
 * - Anything else stays a task chain, which reports its usual usage errors.
 */
export function chooseChainRoute(
	args: string,
	isWorkflow: (name: string) => boolean,
	isTemplateChain: () => boolean,
): ChainRoute {
	const input = args.trim();
	const first = input.split(/\s/, 1)[0] ?? "";
	if (!first || first.includes("[") || first.startsWith("(")) return "task";
	const steps = splitPromptChain(splitChainDeclaration(input).declaration);
	if (steps.length > 0 && steps.every((step) => !/\s/.test(step) && isWorkflow(step))) return "workflow";
	return isTemplateChain() ? "template" : "task";
}
