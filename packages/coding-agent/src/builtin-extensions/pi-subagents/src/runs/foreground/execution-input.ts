// Checks and normalizes a subagent call's parameters before a run starts: mode, chain bindings, repeated counts,
// prompt-driven children, timeout and tool budget.
import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import { normalizeSkillInput } from "../../agents/skills.ts";
import { type DelegatedTaskInput, normalizeChildSpec } from "../../shared/child-spec.ts";
import {
	type ChainStep,
	isDynamicParallelStep,
	isParallelStep,
	type Materialized,
	type SequentialStep,
} from "../../shared/settings.ts";
import type {
	ChildRuntimeConfig,
	ChildSpec,
	Details,
	ResolvedToolBudget,
	ToolBudgetConfig,
} from "../../shared/types.ts";
import { validateExecutionAcceptance } from "../shared/acceptance.ts";
import { ChainOutputValidationError, validateChainOutputBindingsWithContext } from "../shared/chain-outputs.ts";
import { validateToolBudgetConfig } from "../shared/tool-budget.ts";
import type { MaterializedParams, SubagentParamsLike, TaskParam } from "./executor-types.ts";
import { withForkContext } from "./fork-policy.ts";

export function validateExecutionInput(
	params: SubagentParamsLike,
	hasChain: boolean,
	hasTasks: boolean,
	hasSingle: boolean,
	allowClarifyTaskPrompt: boolean,
): AgentToolResult<Details> | null {
	if (Number(hasChain) + Number(hasTasks) + Number(hasSingle) !== 1) {
		return {
			content: [
				{
					type: "text",
					text: "Provide exactly one mode: { task, description, permissions? }, { tasks: [...] }, or { chain: [...] }.",
				},
			],
			isError: true,
			details: { mode: "single" as const, results: [] },
		};
	}

	const acceptanceErrors = validateExecutionAcceptance(params);
	if (acceptanceErrors.length > 0) {
		return {
			content: [{ type: "text", text: acceptanceErrors.join(" ") }],
			isError: true,
			details: { mode: getRequestedModeLabel(params), results: [] },
		};
	}

	if (hasSingle && !params.description) {
		return {
			content: [
				{
					type: "text",
					text: "description is required and must be a concise single-line label (max 80 characters).",
				},
			],
			isError: true,
			details: { mode: "single" as const, results: [] },
		};
	}

	if (hasTasks && params.tasks) {
		for (let i = 0; i < params.tasks.length; i++) {
			const task = params.tasks[i]!;
			if (!task.description) {
				return {
					content: [{ type: "text", text: `description is required (task ${i + 1})` }],
					isError: true,
					details: { mode: "parallel" as const, results: [] },
				};
			}
		}
	}

	if (hasChain && params.chain) {
		if (params.chain.length === 0) {
			return {
				content: [{ type: "text", text: "Chain must have at least one step" }],
				isError: true,
				details: { mode: "chain" as const, results: [] },
			};
		}
		const firstStep = params.chain[0] as ChainStep;
		if (isParallelStep(firstStep)) {
			const missingTaskIndex = firstStep.parallel.findIndex((t) => !t.task);
			if (missingTaskIndex !== -1) {
				return {
					content: [
						{
							type: "text",
							text: `First parallel step: task ${missingTaskIndex + 1} must have a task (no previous output to reference)`,
						},
					],
					isError: true,
					details: { mode: "chain" as const, results: [] },
				};
			}
		} else if (isDynamicParallelStep(firstStep)) {
			return {
				content: [
					{
						type: "text",
						text: "First step in chain cannot be dynamic fanout; expand.from requires a prior structured named output",
					},
				],
				isError: true,
				details: { mode: "chain" as const, results: [] },
			};
		} else if (!(firstStep as SequentialStep).task && !params.task && !allowClarifyTaskPrompt) {
			return {
				content: [{ type: "text", text: "First step in chain must have a task" }],
				isError: true,
				details: { mode: "chain" as const, results: [] },
			};
		}
		for (let i = 0; i < params.chain.length; i++) {
			const step = params.chain[i] as ChainStep;
			if (!isParallelStep(step) && !isDynamicParallelStep(step) && !(step as SequentialStep).description) {
				return {
					content: [{ type: "text", text: `description is required (step ${i + 1})` }],
					isError: true,
					details: { mode: "chain" as const, results: [] },
				};
			}
			if (isParallelStep(step)) {
				const missing = step.parallel.findIndex((t) => !t.description);
				if (missing !== -1) {
					return {
						content: [
							{ type: "text", text: `description is required (step ${i + 1}, parallel task ${missing + 1})` },
						],
						isError: true,
						details: { mode: "chain" as const, results: [] },
					};
				}
			}
			if (isParallelStep(step) && step.parallel.length === 0) {
				return {
					content: [{ type: "text", text: `Parallel step ${i + 1} must have at least one task` }],
					isError: true,
					details: { mode: "chain" as const, results: [] },
				};
			}
		}
	}

	return null;
}

export function validateExecutionChainBindings(
	params: SubagentParamsLike,
	dynamicFanoutMaxItems?: number,
): AgentToolResult<Details> | null {
	if ((params.chain?.length ?? 0) === 0) return null;
	try {
		validateChainOutputBindingsWithContext(params.chain as ChainStep[], { maxItems: dynamicFanoutMaxItems });
	} catch (error) {
		if (error instanceof ChainOutputValidationError) {
			return {
				content: [{ type: "text", text: error.message }],
				isError: true,
				details: { mode: "chain" as const, results: [] },
			};
		}
		throw error;
	}
	return null;
}

function getRequestedModeLabel(params: SubagentParamsLike): Details["mode"] {
	if ((params.chain?.length ?? 0) > 0) return "chain";
	if ((params.tasks?.length ?? 0) > 0) return "parallel";
	if (params.task) return "single";
	return "single";
}

export function buildRequestedModeError(params: SubagentParamsLike, message: string): AgentToolResult<Details> {
	return withForkContext(
		{
			content: [{ type: "text", text: message }],
			isError: true,
			details: { mode: getRequestedModeLabel(params), results: [] },
		},
		params.context,
	);
}

function runtimeConfigFromChildSpec(spec: ChildSpec): ChildRuntimeConfig {
	return {
		name: spec.childId,
		description: spec.description,
		model: spec.model,
		thinking: undefined,
		systemPromptMode: "append",
		inheritProjectContext: true,
		inheritSkills: false,
		acceptanceRole: spec.effectivePermissions === "read-only" ? "read-only" : "writer",
		systemPrompt: "",
		skills: spec.skill === false ? [] : normalizeSkillInput(spec.skill) || undefined,
		output: typeof spec.output === "string" ? spec.output : undefined,
		toolBudget: spec.toolBudget,
	};
}

// The 3 casts to MaterializedParams below: a call sets only one of tasks, chain or task.
// The lists this function leaves alone are empty, or validateExecutionInput (execute) or the
// append-step guard rejects the call before anything runs.
export function internalizePromptDrivenChildren(
	params: SubagentParamsLike,
	options: { runId: string; parentMode?: string; dynamicFanoutMaxItems?: number },
): { params: MaterializedParams; agents: ChildRuntimeConfig[] } {
	const agents: ChildRuntimeConfig[] = [];
	let flatIndex = 0;
	const normalize = <T extends DelegatedTaskInput>(
		input: T,
		defaultTask?: string,
	): { input: Materialized<T>; spec: ChildSpec } => {
		const spec = normalizeChildSpec(input, {
			parentMode: options.parentMode,
			runId: options.runId,
			index: flatIndex,
			defaultTask,
		});
		agents.push(runtimeConfigFromChildSpec(spec));
		return { input: { ...input, agent: spec.childId }, spec };
	};

	if ((params.tasks?.length ?? 0) > 0) {
		const tasks = params.tasks!.map((task) => {
			const normalized = normalize(task);
			flatIndex++;
			return normalized.input;
		});
		return { params: { ...params, tasks } as MaterializedParams, agents };
	}

	if ((params.chain?.length ?? 0) > 0) {
		const chain = params.chain!.map((step) => {
			if (isParallelStep(step)) {
				const parallel = step.parallel.map((task) => {
					const normalized = normalize(task, flatIndex === 0 ? params.task : "{previous}");
					flatIndex++;
					return normalized.input;
				});
				return { ...step, parallel };
			}
			if (isDynamicParallelStep(step)) {
				const normalized = normalize(step.parallel, "{previous}");
				const reserved = step.expand.maxItems ?? options.dynamicFanoutMaxItems ?? 1;
				flatIndex += Math.max(1, reserved);
				return { ...step, parallel: normalized.input };
			}
			const normalized = normalize(step as SequentialStep, flatIndex === 0 ? params.task : "{previous}");
			flatIndex++;
			return normalized.input;
		});
		return { params: { ...params, chain } as MaterializedParams, agents };
	}

	const normalized = normalize({
		agent: params.agent,
		task: params.task ?? "",
		description: params.description,
		permissions: params.permissions,
		cwd: params.cwd,
		model: params.model,
		tier: params.tier,
		thinking: params.thinking,
		skill: params.skill,
		output: params.output,
		outputMode: params.outputMode,
		acceptance: params.acceptance,
		toolBudget: params.toolBudget,
	});
	return {
		params: { ...params, agent: normalized.spec.childId } as MaterializedParams,
		agents,
	};
}

export function resolveForegroundTimeout(params: SubagentParamsLike): { timeoutMs?: number; error?: string } {
	const rawTimeout = params.timeoutMs;
	const rawMaxRuntime = params.maxRuntimeMs;
	if (rawTimeout === undefined && rawMaxRuntime === undefined) return {};
	for (const [name, value] of [
		["timeoutMs", rawTimeout],
		["maxRuntimeMs", rawMaxRuntime],
	] as const) {
		if (value === undefined) continue;
		if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) {
			return { error: `${name} must be a positive integer.` };
		}
	}
	if (rawTimeout !== undefined && rawMaxRuntime !== undefined && rawTimeout !== rawMaxRuntime) {
		return {
			error: "timeoutMs and maxRuntimeMs are aliases; provide only one value or use the same value for both.",
		};
	}
	return { timeoutMs: rawTimeout ?? rawMaxRuntime };
}

export function resolveToolBudget(
	raw: unknown,
	label = "toolBudget",
): { toolBudget?: ResolvedToolBudget; error?: string } {
	const resolved = validateToolBudgetConfig(raw, label);
	return { toolBudget: resolved.budget, error: resolved.error };
}

export function resolveEffectiveToolBudget(input: {
	stepBudget?: ToolBudgetConfig;
	runBudget?: ResolvedToolBudget;
	agentBudget?: ToolBudgetConfig;
	configBudget?: ToolBudgetConfig;
}): { toolBudget?: ResolvedToolBudget; error?: string } {
	if (input.stepBudget !== undefined) return resolveToolBudget(input.stepBudget, "toolBudget");
	if (input.runBudget !== undefined) return { toolBudget: input.runBudget };
	if (input.agentBudget !== undefined) return resolveToolBudget(input.agentBudget, "agent.toolBudget");
	return resolveToolBudget(input.configBudget, "config.toolBudget");
}

function expandTopLevelTaskCounts(tasks: TaskParam[]): { tasks?: TaskParam[]; error?: string } {
	const expanded: TaskParam[] = [];
	for (let taskIndex = 0; taskIndex < tasks.length; taskIndex++) {
		const task = tasks[taskIndex]!;
		const rawCount = (task as TaskParam & { count?: unknown }).count;
		if (rawCount !== undefined && (typeof rawCount !== "number" || !Number.isInteger(rawCount) || rawCount < 1)) {
			return { error: `tasks[${taskIndex}].count must be an integer >= 1` };
		}
		const { count: _count, ...concreteTask } = task;
		for (let repeat = 0; repeat < (rawCount ?? 1); repeat++) {
			expanded.push({ ...concreteTask });
		}
	}
	return { tasks: expanded };
}

function expandChainParallelCounts(chain: ChainStep[]): { chain?: ChainStep[]; error?: string } {
	const expandedChain: ChainStep[] = [];
	for (let stepIndex = 0; stepIndex < chain.length; stepIndex++) {
		const step = chain[stepIndex]!;
		if (!isParallelStep(step)) {
			expandedChain.push(step);
			continue;
		}
		const expandedParallel = [];
		for (let taskIndex = 0; taskIndex < step.parallel.length; taskIndex++) {
			const task = step.parallel[taskIndex]!;
			const rawCount = (task as typeof task & { count?: unknown }).count;
			if (rawCount !== undefined && (typeof rawCount !== "number" || !Number.isInteger(rawCount) || rawCount < 1)) {
				return { error: `chain[${stepIndex}].parallel[${taskIndex}].count must be an integer >= 1` };
			}
			const { count: _count, ...concreteTask } = task;
			for (let repeat = 0; repeat < (rawCount ?? 1); repeat++) {
				expandedParallel.push({ ...concreteTask });
			}
		}
		expandedChain.push({ ...step, parallel: expandedParallel });
	}
	return { chain: expandedChain };
}

export function normalizeRepeatedParallelCounts(params: SubagentParamsLike): {
	params?: SubagentParamsLike;
	error?: AgentToolResult<Details>;
} {
	if (params.tasks) {
		const expandedTasks = expandTopLevelTaskCounts(params.tasks);
		if (expandedTasks.error) {
			return { error: buildRequestedModeError(params, expandedTasks.error) };
		}
		return { params: { ...params, tasks: expandedTasks.tasks } };
	}
	if (params.chain) {
		const expandedChain = expandChainParallelCounts(params.chain);
		if (expandedChain.error) {
			return { error: buildRequestedModeError(params, expandedChain.error) };
		}
		return { params: { ...params, chain: expandedChain.chain } };
	}
	return { params };
}

export function toExecutionErrorResult(params: SubagentParamsLike, error: unknown): AgentToolResult<Details> {
	const message = error instanceof Error ? error.message : String(error);
	return withForkContext(
		{
			content: [{ type: "text", text: message }],
			isError: true,
			details: { mode: getRequestedModeLabel(params), results: [] },
		},
		params.context,
	);
}
