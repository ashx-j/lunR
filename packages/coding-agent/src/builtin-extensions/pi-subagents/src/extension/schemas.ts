/**
 * TypeBox schemas for subagent tool parameters
 */

import { Type } from "typebox";

function keepTopLevelParameterDescriptions<T>(schema: T): T {
	return pruneNestedDescriptions(schema, []) as T;
}

function pruneNestedDescriptions(value: unknown, path: string[]): unknown {
	if (!value || typeof value !== "object") return value;

	const result = Array.isArray(value) ? [] : Object.create(Object.getPrototypeOf(value));
	for (const key of Reflect.ownKeys(value)) {
		const descriptor = Object.getOwnPropertyDescriptor(value, key);
		if (!descriptor) continue;
		// `description` is both JSON Schema help text and the child UI-label parameter.
		if (key === "description" && !isPropertiesMap(path) && !isTopLevelParameterHelpText(path)) continue;
		if ("value" in descriptor) {
			const nextPath = typeof key === "string" ? [...path, key] : path;
			descriptor.value = pruneNestedDescriptions(descriptor.value, nextPath);
		}
		Object.defineProperty(result, key, descriptor);
	}
	return result;
}

function isPropertiesMap(path: string[]): boolean {
	return path[path.length - 1] === "properties";
}

function isTopLevelParameterHelpText(path: string[]): boolean {
	return path.length === 2 && path[0] === "properties";
}

const SkillOverride = Type.Unsafe({
	anyOf: [{ type: "array", items: { type: "string" } }, { type: "boolean", enum: [false] }, { type: "string" }],
	description: "Skill name(s) to make available (comma-separated), array of strings, or false to disable",
});

const OutputOverride = Type.Unsafe({
	anyOf: [{ type: "string" }, { type: "boolean", enum: [false] }],
	description: "Output filename/path (string), or false to disable file output",
});

const OutputModeOverride = Type.String({
	enum: ["inline", "file-only"],
	description:
		"Return saved output inline (default) or only a concise file reference. file-only requires output to be a path.",
});

const TIER_SELECTION_DESCRIPTION =
	"Choose for the child's specific assignment: 'light' for bounded lookups and straightforward verification; 'standard' by default for implementation, debugging, testing, research synthesis, planning, and focused review, including multi-file work; 'heavy' only for a specific reasoning difficulty that makes standard insufficient, such as tightly coupled systems, conflicting architectural constraints, subtle concurrency/state bugs, or security-critical adversarial analysis. When uncertain, choose standard. Length, file count, unfamiliarity, and importance alone do not justify heavy. Heavy does not require a failed standard attempt; escalation should address a reasoning limitation, not missing context or tools.";

// lunr: choose exactly one of tier or model per executable child.
const TierOverride = Type.Optional(
	Type.String({
		enum: ["light", "standard", "heavy"],
		description: `Required by default. ${TIER_SELECTION_DESCRIPTION} Do not combine with model. The configured tier model must be available and authenticated.`,
	}),
);

const ModelOverride = Type.Optional(
	Type.String({
		minLength: 1,
		description:
			"Explicit provider/model id only when the user names a model. Do not combine with tier. Optional thinking belongs in the thinking field or as a known :level suffix.",
	}),
);

const ThinkingOverride = Type.Optional(
	Type.String({
		enum: ["off", "minimal", "low", "medium", "high", "xhigh", "max"],
		description:
			"Thinking level for an explicit model launch. Omit for tier launches (they use configured tier thinking).",
	}),
);

const ReadsOverride = Type.Unsafe({
	anyOf: [
		{ type: "array", items: { type: "string" } },
		{ type: "boolean", enum: [false] },
	],
	description: "Files to read before running (array of filenames), or false to disable",
});

const JsonSchemaObject = Type.Unsafe({
	type: "object",
	additionalProperties: true,
	description: "JSON Schema object for strict structured output. Non-object roots are rejected.",
});

const AcceptanceOverride = Type.Unsafe({
	anyOf: [
		{ type: "string", enum: ["auto", "attested", "checked", "verified", "reviewed"] },
		{ type: "boolean", enum: [false] },
		{ type: "object", additionalProperties: true },
	],
	description:
		'Optional acceptance policy. Omitted means auto-inferred; verified requires configured runtime commands. Reviewed is inferred-only because explicit runs cannot supply an independent reviewer result. Bare "none" requires { level: "none", reason: "..." }, while false is deprecated.',
});

const TurnBudgetOverride = Type.Object(
	{
		maxTurns: Type.Integer({ minimum: 1 }),
		graceTurns: Type.Optional(Type.Integer({ minimum: 0 })),
	},
	{
		additionalProperties: false,
		description:
			"Optional assistant-turn budget. At maxTurns the child is asked to wrap up; after graceTurns additional assistant turns it is aborted and partial output is returned.",
	},
);

const ToolBudgetBlock = Type.Unsafe({
	anyOf: [
		{ type: "array", minItems: 1, items: { type: "string", minLength: 1 } },
		{ type: "string", enum: ["*"] },
	],
});

const ToolBudgetOverride = Type.Object(
	{
		soft: Type.Optional(Type.Integer({ minimum: 1 })),
		hard: Type.Integer({ minimum: 1 }),
		block: Type.Optional(ToolBudgetBlock),
	},
	{
		additionalProperties: false,
		description:
			"Optional child tool-call budget. soft nudges the child; after hard, block tools (default read/grep/find/ls, or '*' for all tools) are blocked so the child can finalize.",
	},
);

const DescriptionField = Type.String({
	minLength: 1,
	maxLength: 80,
	description:
		"Required concise single-line UI label (max 80 characters). Presentation metadata only; not used as an identifier.",
});

const PermissionsField = Type.Optional(
	Type.String({
		enum: ["full", "read-only"],
		description:
			"Child permission level. Omit or 'full' for coding tools (read/search/shell/edit/write/web/LSP/MCP). 'read-only' inspects without edit/write. Read-only parents must pass 'read-only'.",
	}),
);

const TaskItem = Type.Object({
	task: Type.String({ description: "Complete model-authored prompt sent to the child." }),
	description: DescriptionField,
	permissions: PermissionsField,
	cwd: Type.Optional(Type.String()),
	count: Type.Optional(
		Type.Integer({ minimum: 1, description: "Repeat this parallel task N times with the same settings." }),
	),
	output: Type.Optional(OutputOverride),
	outputMode: Type.Optional(OutputModeOverride),
	reads: Type.Optional(ReadsOverride),
	progress: Type.Optional(Type.Boolean({ description: "Enable progress.md tracking for this task" })),
	tier: TierOverride,
	model: ModelOverride,
	thinking: ThinkingOverride,
	skill: Type.Optional(SkillOverride),
	toolBudget: Type.Optional(ToolBudgetOverride),
	acceptance: Type.Optional(AcceptanceOverride),
});

// Parallel task item (within a parallel step)
export const ParallelTaskSchema = Type.Object({
	task: Type.Optional(
		Type.String({
			description: "Task template with {task}, {previous}, {chain_dir} variables. Defaults to {previous}.",
		}),
	),
	description: DescriptionField,
	permissions: PermissionsField,
	phase: Type.Optional(Type.String({ description: "Optional phase/group label for status and graph rendering." })),
	label: Type.Optional(Type.String({ description: "Optional user-facing label for this parallel task." })),
	as: Type.Optional(
		Type.String({ description: "Optional safe identifier used as {outputs.name} in later chain steps." }),
	),
	outputSchema: Type.Optional(JsonSchemaObject),
	cwd: Type.Optional(Type.String()),
	count: Type.Optional(
		Type.Integer({ minimum: 1, description: "Repeat this parallel task N times with the same settings." }),
	),
	output: Type.Optional(OutputOverride),
	outputMode: Type.Optional(OutputModeOverride),
	reads: Type.Optional(ReadsOverride),
	progress: Type.Optional(Type.Boolean({ description: "Enable progress.md tracking in {chain_dir}" })),
	skill: Type.Optional(SkillOverride),
	tier: TierOverride,
	model: ModelOverride,
	thinking: ThinkingOverride,
	toolBudget: Type.Optional(ToolBudgetOverride),
	acceptance: Type.Optional(AcceptanceOverride),
});

export const DynamicExpandSchema = Type.Object(
	{
		from: Type.Object(
			{
				output: Type.String({ description: "Prior named structured output to expand from." }),
				path: Type.String({ description: "JSON Pointer into the structured output, e.g. /items." }),
			},
			{ additionalProperties: false },
		),
		item: Type.Optional(Type.String({ description: "Template variable name for each item. Defaults to item." })),
		key: Type.Optional(Type.String({ description: "JSON Pointer relative to each item for stable child ids." })),
		maxItems: Type.Optional(
			Type.Integer({ minimum: 0, description: "Required fanout bound unless configured globally." }),
		),
		onEmpty: Type.Optional(
			Type.String({ enum: ["skip", "fail"], description: "Empty input behavior. Defaults to skip." }),
		),
	},
	{ additionalProperties: false },
);

export const DynamicParallelTemplateSchema = Type.Object(
	{
		task: Type.Optional(
			Type.String({
				description:
					"Task template with {item}, {item.path}, {task}, {previous}, {chain_dir}, and {outputs.name} variables.",
			}),
		),
		description: Type.String({
			minLength: 1,
			maxLength: 80,
			description:
				"Required concise single-line UI label. May use the same template variables as task. Maximum 80 characters.",
		}),
		permissions: PermissionsField,
		phase: Type.Optional(Type.String({ description: "Optional phase/group label for status and graph rendering." })),
		label: Type.Optional(Type.String({ description: "Optional user-facing label; item templates are supported." })),
		outputSchema: Type.Optional(JsonSchemaObject),
		cwd: Type.Optional(Type.String()),
		output: Type.Optional(OutputOverride),
		outputMode: Type.Optional(OutputModeOverride),
		reads: Type.Optional(ReadsOverride),
		progress: Type.Optional(Type.Boolean({ description: "Enable progress.md tracking in {chain_dir}" })),
		skill: Type.Optional(SkillOverride),
		tier: TierOverride,
		model: ModelOverride,
		thinking: ThinkingOverride,
		toolBudget: Type.Optional(ToolBudgetOverride),
		acceptance: Type.Optional(AcceptanceOverride),
	},
	{ additionalProperties: false },
);

export const DynamicCollectSchema = Type.Object(
	{
		as: Type.String({ description: "Safe output name for the ordered collected result array." }),
		outputSchema: Type.Optional(JsonSchemaObject),
	},
	{ additionalProperties: false },
);

// Flattened so chain steps do not need an object-shape anyOf/oneOf union.
export const ChainItem = Type.Object(
	{
		task: Type.Optional(
			Type.String({
				description:
					"Task template with variables: {task}=original request, {previous}=prior step's text response, {chain_dir}=shared folder, {outputs.name}=prior named output. Required for first sequential step, defaults to '{previous}' for subsequent steps.",
			}),
		),
		description: Type.Optional(DescriptionField),
		permissions: PermissionsField,
		phase: Type.Optional(Type.String({ description: "Optional phase/group label for status and graph rendering." })),
		label: Type.Optional(Type.String({ description: "Optional user-facing label for this chain step." })),
		as: Type.Optional(
			Type.String({ description: "Optional safe identifier used as {outputs.name} in later chain steps." }),
		),
		outputSchema: Type.Optional(JsonSchemaObject),
		cwd: Type.Optional(Type.String()),
		output: Type.Optional(OutputOverride),
		outputMode: Type.Optional(OutputModeOverride),
		reads: Type.Optional(ReadsOverride),
		progress: Type.Optional(Type.Boolean({ description: "Enable progress.md tracking in {chain_dir}" })),
		skill: Type.Optional(SkillOverride),
		tier: TierOverride,
		model: ModelOverride,
		thinking: ThinkingOverride,
		toolBudget: Type.Optional(ToolBudgetOverride),
		acceptance: Type.Optional(AcceptanceOverride),
		parallel: Type.Optional(
			Type.Unsafe({
				anyOf: [
					Type.Array(ParallelTaskSchema, { minItems: 1, description: "Tasks to run in parallel" }),
					DynamicParallelTemplateSchema,
				],
				description:
					"Static parallel tasks array, or a single dynamic fanout child template when expand/collect are present.",
			}),
		),
		expand: Type.Optional(DynamicExpandSchema),
		collect: Type.Optional(DynamicCollectSchema),
		concurrency: Type.Optional(Type.Number({ description: "Max concurrent tasks (default: unlimited)" })),
		failFast: Type.Optional(Type.Boolean({ description: "Stop on first failure (default: false)" })),
		worktree: Type.Optional(
			Type.Boolean({
				description: "Create isolated git worktrees for each parallel task.",
			}),
		),
	},
	{
		description:
			"Chain step: use {task, description, tier|model, permissions?} for sequential, {parallel: [...]} for static concurrent execution, or {expand, parallel: {...}, collect} for dynamic fanout. Every executable child needs exactly one of tier or model.",
		additionalProperties: false,
	},
);

const ControlOverrides = Type.Object({
	enabled: Type.Optional(
		Type.Boolean({ description: "Enable/disable subagent control attention tracking for this run" }),
	),
	needsAttentionAfterMs: Type.Optional(
		Type.Integer({ minimum: 1, description: "No-observed-activity window before a run needs attention" }),
	),
	activeNoticeAfterMs: Type.Optional(
		Type.Integer({ minimum: 1, description: "Active-long-running notice threshold by elapsed ms (default: 240000)" }),
	),
	activeNoticeAfterTurns: Type.Optional(
		Type.Integer({
			minimum: 1,
			description: "Optional active-long-running notice threshold by assistant turns (disabled by default)",
		}),
	),
	activeNoticeAfterTokens: Type.Optional(
		Type.Integer({
			minimum: 1,
			description: "Optional active-long-running notice threshold by total tokens (disabled by default)",
		}),
	),
	failedToolAttemptsBeforeAttention: Type.Optional(
		Type.Integer({
			minimum: 1,
			description: "Consecutive mutating-tool failures before escalating to needs_attention (default: 3)",
		}),
	),
	notifyOn: Type.Optional(
		Type.Array(Type.String({ enum: ["active_long_running", "needs_attention"] }), {
			description:
				"Control event types that should notify the parent/orchestrator. Defaults to active_long_running and needs_attention.",
		}),
	),
	notifyChannels: Type.Optional(
		Type.Array(Type.String({ enum: ["event", "async", "intercom"] }), {
			description: "Notification channels to use when available. Defaults to event, async, and intercom.",
		}),
	),
});

const SubagentParamsSchema = Type.Object({
	task: Type.Optional(Type.String({ description: "Complete model-authored prompt sent to the child (SINGLE mode)." })),
	description: Type.Optional(DescriptionField),
	permissions: PermissionsField,
	// Control action (when present, tool operates in control mode rather than execution)
	action: Type.Optional(
		Type.String({
			description:
				"Control action only. Must be omitted for execution mode (single, parallel, or chain). Runtime: status, interrupt, stop, resume, steer, append-step, doctor, watchdog.*, schedule*.",
		}),
	),
	id: Type.Optional(
		Type.String({
			description:
				"Run id or prefix for action='status', action='interrupt', action='stop', action='resume', action='steer', or action='append-step'.",
		}),
	),
	runId: Type.Optional(
		Type.String({
			description:
				"Target run ID for action='interrupt', action='stop', action='resume', action='steer', or action='append-step'. Prefer id for new calls.",
		}),
	),
	dir: Type.Optional(
		Type.String({
			description: "Async run directory for action='status', action='stop', action='resume', or action='steer'.",
		}),
	),
	index: Type.Optional(
		Type.Integer({
			minimum: 0,
			description: "Zero-based child index for actions that target a specific child or transcript.",
		}),
	),
	view: Type.Optional(
		Type.String({
			enum: ["fleet", "transcript"],
			description:
				"Optional status view. Use view='fleet' for a read-only active foreground/async fleet surface, or view='transcript' with id/dir (and optional index) to tail a run transcript.",
		}),
	),
	lines: Type.Optional(
		Type.Integer({
			minimum: 1,
			maximum: 500,
			description: "Maximum transcript lines for action='status', view='transcript'. Defaults to 80.",
		}),
	),
	message: Type.Optional(
		Type.String({
			description:
				"Follow-up message for action='resume' or non-terminal guidance for action='steer'. Use index to choose a child from multi-child runs.",
		}),
	),
	schedule: Type.Optional(
		Type.String({
			description:
				"Explicit one-shot schedule for action='schedule'. Only honored when scheduledRuns.enabled is true. Use '+10m' or a future ISO timestamp with timezone; scheduled runs always launch async with fresh context.",
		}),
	),
	scheduleName: Type.Optional(Type.String({ description: "Optional display name for action='schedule'." })),
	tasks: Type.Optional(
		Type.Array(TaskItem, {
			description:
				"PARALLEL mode: [{task, description, tier|model, thinking?, permissions?, count?, output?, outputMode?, reads?, progress?}, ...]",
		}),
	),
	concurrency: Type.Optional(
		Type.Integer({
			minimum: 1,
			description:
				"Top-level PARALLEL mode only: max concurrent tasks. Defaults to config.parallel.concurrency or unlimited.",
		}),
	),
	worktree: Type.Optional(
		Type.Boolean({
			description: "Create isolated git worktrees for parallel tasks; requires clean git state.",
		}),
	),
	chain: Type.Optional(
		Type.Array(ChainItem, {
			description:
				"CHAIN mode: sequential steps; each result becomes {previous}. append-step takes one tail step and may use {chain_dir}/{outputs.name}.",
		}),
	),
	context: Type.Optional(
		Type.String({
			enum: ["fresh"],
			description: "Children always start with a fresh session. Fork context is not available.",
		}),
	),
	chainDir: Type.Optional(
		Type.String({ description: "Persistent chain artifact directory; defaults to user-scoped temp storage." }),
	),
	async: Type.Optional(
		Type.Boolean({
			description:
				"Run async in the background. Defaults to true when omitted; set false for immediate foreground results.",
		}),
	),
	timeoutMs: Type.Optional(
		Type.Integer({
			minimum: 1,
			description:
				"Optional run-level timeout in ms for foreground and async/background runs. Alias of maxRuntimeMs.",
		}),
	),
	maxRuntimeMs: Type.Optional(
		Type.Integer({
			minimum: 1,
			description: "Alias of timeoutMs for optional run-level timeout in foreground and async/background runs.",
		}),
	),
	turnBudget: Type.Optional(TurnBudgetOverride),
	toolBudget: Type.Optional(ToolBudgetOverride),
	cwd: Type.Optional(Type.String()),
	artifacts: Type.Optional(Type.Boolean({ description: "Write debug artifacts (default: true)" })),
	includeProgress: Type.Optional(Type.Boolean({ description: "Include full progress in result (default: false)" })),
	sessionDir: Type.Optional(Type.String({ description: "Directory to store session logs (default: temp)" })),
	// Clarification TUI
	clarify: Type.Optional(
		Type.Boolean({
			description:
				"Show the interactive TUI preview/editor before execution. clarify:true keeps the run foreground even when async is omitted or true.",
		}),
	),
	control: Type.Optional(ControlOverrides),
	output: Type.Optional(
		Type.Unsafe({
			anyOf: [{ type: "string" }, { type: "boolean", enum: [false] }],
			description:
				"Output file for a single child (string), or false to disable. Relative paths resolve against cwd.",
		}),
	),
	outputMode: Type.Optional(OutputModeOverride),
	skill: Type.Optional(SkillOverride),
	tier: Type.Optional(
		Type.String({
			enum: ["light", "standard", "heavy"],
			description: `Preferred for SINGLE execution. Required by default. Omit for control actions. Do not combine with model; PARALLEL and CHAIN children carry their own tier or model. ${TIER_SELECTION_DESCRIPTION}`,
		}),
	),
	model: Type.Optional(
		Type.String({
			minLength: 1,
			description:
				"Explicit provider/model for SINGLE execution only when the user names a model. Do not combine with tier.",
		}),
	),
	thinking: Type.Optional(
		Type.String({
			enum: ["off", "minimal", "low", "medium", "high", "xhigh", "max"],
			description:
				"Thinking level for an explicit model launch. Tier launches use configured tier thinking instead.",
		}),
	),
	acceptance: Type.Optional(AcceptanceOverride),
});

export const SubagentParams = keepTopLevelParameterDescriptions(SubagentParamsSchema);

const acpParams = Type.Omit(SubagentParamsSchema, ["schedule", "scheduleName"]);
acpParams.properties.action = Type.Optional(
	Type.String({
		description:
			"Control action only. Must be omitted for execution mode (single, parallel, or chain). Runtime: status, interrupt, stop, resume, steer, append-step, doctor, watchdog.*. Scheduling is unavailable in ACP; use the client's scheduler.",
	}),
);
export const AcpSubagentParams = keepTopLevelParameterDescriptions(acpParams);

const SubagentWaitParamsSchema = Type.Object({
	id: Type.Optional(
		Type.String({
			description:
				"Async run or remembered detached foreground run id/prefix to wait for one specific run. Omit to wait across every active async run started in this session.",
		}),
	),
	questionId: Type.Optional(
		Type.String({
			description:
				"Wait for one supervisor question id from subagent_supervisor action='ask'. Returns when that question is answered, expired, or cancelled. Separate from final async run results.",
		}),
	),
	all: Type.Optional(
		Type.Boolean({
			description:
				"Wait for ALL active runs to finish. Default false: return as soon as the first run finishes, so a fleet manager can spawn a replacement and wait again. Ignored when id or questionId targets one item.",
		}),
	),
	timeoutMs: Type.Optional(
		Type.Integer({
			minimum: 1,
			description:
				"Give up waiting after this many milliseconds (the runs keep going regardless). Defaults to 1800000 (30 minutes).",
		}),
	),
});

export const SubagentWaitParams = keepTopLevelParameterDescriptions(SubagentWaitParamsSchema);
