import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { SUBAGENT_CHILD_AUTO_REVIEW_ENV, snapshotParentAutoReview } from "../../../../../core/auto-review.ts";
import { subagentCommunicationEnabled } from "../../../../../core/settings-manager.ts";
import {
	CHILD_DESCRIPTION_ENV,
	SUPERVISOR_PROTOCOL_ENV,
	SUPERVISOR_PROTOCOL_VERSION,
} from "../../intercom/communication.ts";
import { THINKING_LEVELS } from "../../shared/model-info.ts";
import { type JsonSchemaObject, type ResolvedToolBudget, TEMP_ROOT_DIR } from "../../shared/types.ts";
import { getAgentDir } from "../../shared/utils.ts";
import {
	CHILD_WATCHDOG_CONFIG_ENV,
	type ChildWatchdogConfig,
	encodeChildWatchdogConfig,
} from "../../watchdog/child-status.ts";
import { WAIT_TOOL_ENABLED_ENV } from "../background/wait-config.ts";
import { resolveMcpDirectToolNames } from "./mcp-direct-tool-allowlist.ts";
import { encodeNestedPathEnv, type NestedPathEntry, parseNestedPathEnv } from "./nested-path.ts";
import { STRUCTURED_OUTPUT_CAPTURE_ENV, STRUCTURED_OUTPUT_SCHEMA_ENV } from "./structured-output.ts";
import { CHILD_TOOL_DIAGNOSTIC_PATH_ENV, REQUIRED_CHILD_TOOLS_ENV } from "./tool-availability.ts";
import { encodeToolBudgetEnv, TOOL_BUDGET_ENV } from "./tool-budget.ts";

const TASK_ARG_LIMIT = 8000;
// lunr: the bake-in compiles extensions to dist/*.js only; upstream dev mode ships .ts.
// Resolve the .ts sibling when present, else fall back to the compiled .js so child
// processes always get a path that exists (the extension loader accepts both).
function resolveRuntimeScriptPath(basePathWithoutExt: string): string {
	const tsPath = `${basePathWithoutExt}.ts`;
	if (fs.existsSync(tsPath)) return tsPath;
	return `${basePathWithoutExt}.js`;
}
const PROMPT_RUNTIME_EXTENSION_PATH = resolveRuntimeScriptPath(
	path.join(path.dirname(fileURLToPath(import.meta.url)), "subagent-prompt-runtime"),
);
const FANOUT_CHILD_EXTENSION_PATH = resolveRuntimeScriptPath(
	path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "extension", "fanout-child"),
);
export const SUBAGENT_COMMUNICATION_ENV = "PI_SUBAGENT_COMMUNICATION_ENABLED";
export const SUBAGENT_CHILD_ENV = "PI_SUBAGENT_CHILD";
export const SUBAGENT_ORCHESTRATOR_TARGET_ENV = "PI_SUBAGENT_ORCHESTRATOR_TARGET";
export const SUBAGENT_ORCHESTRATOR_SESSION_ID_ENV = "PI_SUBAGENT_ORCHESTRATOR_SESSION_ID";
export const SUBAGENT_SUPERVISOR_SESSION_ID_ENV = "PI_SUBAGENT_SUPERVISOR_SESSION_ID";
export const SUBAGENT_SUPERVISOR_CHANNEL_DIR_ENV = "PI_SUBAGENT_SUPERVISOR_CHANNEL_DIR";
export const SUBAGENT_RUN_ID_ENV = "PI_SUBAGENT_RUN_ID";
export const SUBAGENT_CHILD_AGENT_ENV = "PI_SUBAGENT_CHILD_AGENT";
export const SUBAGENT_CHILD_INDEX_ENV = "PI_SUBAGENT_CHILD_INDEX";
export const SUBAGENT_FANOUT_CHILD_ENV = "PI_SUBAGENT_FANOUT_CHILD";
export const SUBAGENT_PARENT_EVENT_SINK_ENV = "PI_SUBAGENT_PARENT_EVENT_SINK";
export const SUBAGENT_PARENT_CONTROL_INBOX_ENV = "PI_SUBAGENT_PARENT_CONTROL_INBOX";
export const SUBAGENT_PARENT_ROOT_RUN_ID_ENV = "PI_SUBAGENT_PARENT_ROOT_RUN_ID";
export const SUBAGENT_PARENT_RUN_ID_ENV = "PI_SUBAGENT_PARENT_RUN_ID";
export const SUBAGENT_PARENT_CHILD_INDEX_ENV = "PI_SUBAGENT_PARENT_CHILD_INDEX";
export const SUBAGENT_PARENT_DEPTH_ENV = "PI_SUBAGENT_PARENT_DEPTH";
export const SUBAGENT_PARENT_PATH_ENV = "PI_SUBAGENT_PARENT_PATH";
export const SUBAGENT_PARENT_CAPABILITY_TOKEN_ENV = "PI_SUBAGENT_PARENT_CAPABILITY_TOKEN";
export const SUBAGENT_PARENT_SESSION_ENV = "PI_SUBAGENT_PARENT_SESSION";
export const SUBAGENT_PARENT_PERMISSION_MODE_ENV = "PI_SUBAGENT_PARENT_PERMISSION_MODE";
export const SUBAGENT_CHILD_PERMISSION_ENV = "PI_SUBAGENT_CHILD_PERMISSION";
export const SUBAGENT_STEER_INBOX_ENV = "PI_SUBAGENT_STEER_INBOX";
export const SUBAGENT_STEER_CAPABILITY_ENV = "PI_SUBAGENT_STEER_CAPABILITY";
export const SUBAGENT_STEER_ACK_DIR_ENV = "PI_SUBAGENT_STEER_ACK_DIR";

interface BuildPiArgsInput {
	parentSessionId?: string;
	/** Run ownership is a session file or in-memory UUID; parentSessionId remains the routing UUID. */
	supervisorSessionId?: string;
	baseArgs: string[];
	task: string;
	sessionEnabled: boolean;
	sessionDir?: string;
	sessionFile?: string;
	model?: string;
	thinking?: string | false;
	systemPromptMode?: "append" | "replace";
	inheritProjectContext: boolean;
	inheritSkills: boolean;
	requireReadTool?: boolean;
	tools?: string[];
	extensions?: string[];
	subagentOnlyExtensions?: string[];
	systemPrompt?: string | null;
	mcpDirectTools?: string[];
	cwd?: string;
	promptFileStem?: string;
	intercomSessionName?: string;
	orchestratorIntercomTarget?: string;
	runId?: string;
	childAgentName?: string;
	childIndex?: number;
	parentEventSink?: string;
	parentControlInbox?: string;
	parentRootRunId?: string;
	parentRunId?: string;
	parentChildIndex?: number;
	parentDepth?: number;
	parentPath?: NestedPathEntry[];
	parentCapabilityToken?: string;
	steerInboxDir?: string;
	steerCapabilityPath?: string;
	steerAckDir?: string;
	structuredOutput?: {
		schema: JsonSchemaObject;
		schemaPath: string;
		outputPath: string;
	};
	toolBudget?: ResolvedToolBudget;
	childWatchdog?: ChildWatchdogConfig;
	waitToolEnabled?: boolean;
	parentPermissionMode?: string;
	/** Parent's auto-review snapshot for async runners, which can't see the parent session. */
	parentAutoReview?: string;
	childPermission?: "full" | "read-only";
	excludeTools?: string[];
	childId?: string;
	childDescription?: string;
	communicationEnabled?: boolean;
}

interface BuildPiArgsResult {
	args: string[];
	env: Record<string, string | undefined>;
	tempDir?: string;
	toolDiagnosticPath?: string;
}

function sanitizeSupervisorChannelSegment(value: string): string {
	return (
		value
			.trim()
			.replace(/[^A-Za-z0-9._-]+/g, "-")
			.replace(/^-+|-+$/g, "") || "unknown"
	);
}

function supervisorChannelDir(runId: string, agent: string, childIndex: number): string {
	return path.join(
		TEMP_ROOT_DIR,
		"supervisor-channels",
		`${sanitizeSupervisorChannelSegment(runId)}-${sanitizeSupervisorChannelSegment(agent)}-${childIndex}`,
	);
}

// A defined model always comes back as a string.
export function applyThinkingSuffix(
	model: string,
	thinking: string | false | undefined,
	replaceExisting?: boolean,
): string;
export function applyThinkingSuffix(
	model: string | undefined,
	thinking: string | false | undefined,
	replaceExisting?: boolean,
): string | undefined;
export function applyThinkingSuffix(
	model: string | undefined,
	thinking: string | false | undefined,
	replaceExisting = false,
): string | undefined {
	if (!model || !thinking) return model;
	const colonIdx = model.lastIndexOf(":");
	if (colonIdx !== -1 && THINKING_LEVELS.some((level) => level === model.substring(colonIdx + 1))) {
		return replaceExisting ? `${model.slice(0, colonIdx)}:${thinking}` : model;
	}
	return `${model}:${thinking}`;
}

export function buildPiArgs(input: BuildPiArgsInput): BuildPiArgsResult {
	const communicationEnabled =
		input.communicationEnabled ?? subagentCommunicationEnabled(input.cwd ?? process.cwd(), getAgentDir());
	const args = [...input.baseArgs];

	if (input.sessionFile) {
		fs.mkdirSync(path.dirname(input.sessionFile), { recursive: true });
		args.push("--session", input.sessionFile);
	} else {
		if (!input.sessionEnabled) {
			args.push("--no-session");
		}
		if (input.sessionDir) {
			fs.mkdirSync(input.sessionDir, { recursive: true });
			args.push("--session-dir", input.sessionDir);
		}
	}

	const modelArg = applyThinkingSuffix(input.model, input.thinking);
	if (modelArg) {
		args.push("--model", modelArg);
	}

	const declaredBuiltinToolsBase =
		input.tools?.filter(
			(tool) =>
				!(tool.includes("/") || tool.endsWith(".ts") || tool.endsWith(".js")) &&
				(communicationEnabled || (tool !== "contact_supervisor" && tool !== "intercom")),
		) ?? [];
	const declaredBuiltinTools =
		input.requireReadTool && input.tools?.length && !declaredBuiltinToolsBase.includes("read")
			? ["read", ...declaredBuiltinToolsBase]
			: declaredBuiltinToolsBase;
	const fanoutAuthorized = declaredBuiltinTools.includes("subagent");
	const toolExtensionPaths: string[] = [];
	let requiredChildTools: string[] = [];
	if (input.tools?.length) {
		const allowedTools = [...declaredBuiltinTools];
		for (const tool of input.tools) {
			if (
				!declaredBuiltinTools.includes(tool) &&
				(tool.includes("/") || tool.endsWith(".ts") || tool.endsWith(".js"))
			) {
				toolExtensionPaths.push(tool);
			}
		}
		if (allowedTools.length > 0) {
			if (input.mcpDirectTools?.length) {
				allowedTools.push(...resolveMcpDirectToolNames(input.mcpDirectTools, input.cwd));
			}
			if (input.structuredOutput) allowedTools.push("structured_output");
			requiredChildTools = [...new Set(allowedTools)];
			args.push("--tools", requiredChildTools.join(","));
		}
	}
	const excludedTools = [
		...(input.excludeTools ?? []),
		...(communicationEnabled ? [] : ["contact_supervisor", "intercom"]),
	];
	if (excludedTools.length) {
		args.push("--exclude-tools", [...new Set(excludedTools)].join(","));
	}

	const runtimeExtensions = fanoutAuthorized
		? [PROMPT_RUNTIME_EXTENSION_PATH, FANOUT_CHILD_EXTENSION_PATH]
		: [PROMPT_RUNTIME_EXTENSION_PATH];
	if (input.extensions !== undefined) {
		args.push("--no-extensions");
		for (const extPath of [
			...new Set([
				...runtimeExtensions,
				...toolExtensionPaths,
				...input.extensions,
				...(input.subagentOnlyExtensions ?? []),
			]),
		]) {
			args.push("--extension", extPath);
		}
	} else {
		for (const extPath of [
			...new Set([...runtimeExtensions, ...toolExtensionPaths, ...(input.subagentOnlyExtensions ?? [])]),
		]) {
			args.push("--extension", extPath);
		}
	}

	if (!input.inheritSkills) {
		args.push("--no-skills");
	}

	let tempDir: string | undefined;
	if (input.systemPrompt !== undefined && input.systemPrompt !== null) {
		tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-subagent-"));
		const stem = (input.promptFileStem ?? "prompt").replace(/[^\w.-]/g, "_");
		const promptPath = path.join(tempDir, `${stem}.md`);
		fs.writeFileSync(promptPath, input.systemPrompt, { mode: 0o600 });
		args.push(input.systemPromptMode === "replace" ? "--system-prompt" : "--append-system-prompt", promptPath);
	}

	if (input.task.length > TASK_ARG_LIMIT) {
		if (!tempDir) {
			tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-subagent-"));
		}
		const taskFilePath = path.join(tempDir, "task.md");
		fs.writeFileSync(taskFilePath, `Task: ${input.task}`, { mode: 0o600 });
		args.push(`@${taskFilePath}`);
	} else {
		args.push(`Task: ${input.task}`);
	}

	const env: Record<string, string | undefined> = {};
	let toolDiagnosticPath: string | undefined;
	if (requiredChildTools.length > 0) {
		if (!tempDir) tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-subagent-"));
		toolDiagnosticPath = path.join(tempDir, "tool-diagnostic.json");
		env[REQUIRED_CHILD_TOOLS_ENV] = JSON.stringify(requiredChildTools);
		env[CHILD_TOOL_DIAGNOSTIC_PATH_ENV] = toolDiagnosticPath;
	}
	env[SUBAGENT_CHILD_ENV] = "1";
	env[SUBAGENT_COMMUNICATION_ENV] = communicationEnabled ? "1" : "0";
	env[SUBAGENT_CHILD_PERMISSION_ENV] =
		input.childPermission ?? (input.parentPermissionMode === "read-only" ? "read-only" : "full");
	env[SUBAGENT_PARENT_PERMISSION_MODE_ENV] = "";
	// lunr: a full-access child of an auto-mode parent runs in auto with the parent's reviewer.
	env[SUBAGENT_CHILD_AUTO_REVIEW_ENV] =
		env[SUBAGENT_CHILD_PERMISSION_ENV] === "full"
			? (input.parentAutoReview ?? snapshotParentAutoReview(input.parentSessionId))
			: "";
	env[SUBAGENT_FANOUT_CHILD_ENV] = fanoutAuthorized ? "1" : "0";
	if (input.waitToolEnabled !== undefined) {
		env[WAIT_TOOL_ENABLED_ENV] = input.waitToolEnabled ? "true" : "false";
	}
	const inheritedNestedRoute = Boolean(
		process.env[SUBAGENT_PARENT_EVENT_SINK_ENV] &&
			process.env[SUBAGENT_PARENT_ROOT_RUN_ID_ENV] &&
			process.env[SUBAGENT_PARENT_CAPABILITY_TOKEN_ENV],
	);
	const parentRunId =
		input.parentRunId ??
		input.runId ??
		(inheritedNestedRoute ? process.env[SUBAGENT_RUN_ID_ENV] : undefined) ??
		process.env[SUBAGENT_PARENT_RUN_ID_ENV] ??
		"";
	const parentChildIndex =
		input.parentChildIndex !== undefined
			? String(input.parentChildIndex)
			: input.childIndex !== undefined
				? String(input.childIndex)
				: (process.env[SUBAGENT_PARENT_CHILD_INDEX_ENV] ?? "");
	const inheritedDepth = Number(process.env[SUBAGENT_PARENT_DEPTH_ENV]);
	const parentDepth =
		input.parentDepth ?? (inheritedNestedRoute && Number.isFinite(inheritedDepth) ? inheritedDepth + 1 : 1);
	const parentPath = input.parentPath ?? [
		...parseNestedPathEnv(process.env[SUBAGENT_PARENT_PATH_ENV]),
		...(parentRunId
			? [
					{
						runId: parentRunId,
						...(parentChildIndex && /^\d+$/.test(parentChildIndex)
							? { stepIndex: Number(parentChildIndex) }
							: {}),
						...(input.childAgentName ? { agent: input.childAgentName } : {}),
					},
				]
			: []),
	];
	env[SUBAGENT_PARENT_EVENT_SINK_ENV] = fanoutAuthorized
		? (input.parentEventSink ?? process.env[SUBAGENT_PARENT_EVENT_SINK_ENV] ?? "")
		: "";
	env[SUBAGENT_PARENT_CONTROL_INBOX_ENV] = fanoutAuthorized
		? (input.parentControlInbox ?? process.env[SUBAGENT_PARENT_CONTROL_INBOX_ENV] ?? "")
		: "";
	env[SUBAGENT_PARENT_ROOT_RUN_ID_ENV] = fanoutAuthorized
		? (input.parentRootRunId ?? process.env[SUBAGENT_PARENT_ROOT_RUN_ID_ENV] ?? input.runId ?? "")
		: "";
	env[SUBAGENT_PARENT_RUN_ID_ENV] = fanoutAuthorized ? parentRunId : "";
	env[SUBAGENT_PARENT_CHILD_INDEX_ENV] = fanoutAuthorized ? parentChildIndex : "";
	env[SUBAGENT_PARENT_DEPTH_ENV] = fanoutAuthorized ? String(parentDepth) : "";
	env[SUBAGENT_PARENT_PATH_ENV] = fanoutAuthorized ? encodeNestedPathEnv(parentPath) : "";
	env[SUBAGENT_PARENT_CAPABILITY_TOKEN_ENV] = fanoutAuthorized
		? (input.parentCapabilityToken ?? process.env[SUBAGENT_PARENT_CAPABILITY_TOKEN_ENV] ?? "")
		: "";
	env.PI_SUBAGENT_INHERIT_PROJECT_CONTEXT = input.inheritProjectContext ? "1" : "0";
	env.PI_SUBAGENT_INHERIT_SKILLS = input.inheritSkills ? "1" : "0";
	env.PI_SUBAGENT_INTERCOM_SESSION_NAME = communicationEnabled ? (input.intercomSessionName ?? "") : "";
	env[SUBAGENT_ORCHESTRATOR_TARGET_ENV] = communicationEnabled ? (input.orchestratorIntercomTarget ?? "") : "";
	env[SUBAGENT_ORCHESTRATOR_SESSION_ID_ENV] = communicationEnabled ? (input.parentSessionId ?? "") : "";
	env[SUBAGENT_SUPERVISOR_SESSION_ID_ENV] = communicationEnabled ? (input.supervisorSessionId ?? "") : "";
	env[SUBAGENT_SUPERVISOR_CHANNEL_DIR_ENV] = "";
	env[SUPERVISOR_PROTOCOL_ENV] = String(SUPERVISOR_PROTOCOL_VERSION);
	env[CHILD_DESCRIPTION_ENV] = input.childDescription ?? input.childAgentName ?? "";
	if (communicationEnabled && input.parentSessionId && input.runId && (input.childId || input.childAgentName)) {
		const childIndex = input.childIndex ?? 0;
		const channelAgent = input.childId ?? input.childAgentName!;
		const channelDir = supervisorChannelDir(input.runId, channelAgent, childIndex);
		fs.mkdirSync(path.join(channelDir, "requests"), { recursive: true });
		fs.mkdirSync(path.join(channelDir, "replies"), { recursive: true });
		fs.mkdirSync(path.join(channelDir, "questions"), { recursive: true });
		env[SUBAGENT_SUPERVISOR_CHANNEL_DIR_ENV] = channelDir;
		env[SUBAGENT_CHILD_INDEX_ENV] = String(childIndex);
	}
	if (input.runId) {
		env[SUBAGENT_RUN_ID_ENV] = input.runId;
	}
	if (input.childId || input.childAgentName) {
		env[SUBAGENT_CHILD_AGENT_ENV] = input.childId ?? input.childAgentName;
	}
	if (input.childIndex !== undefined) {
		env[SUBAGENT_CHILD_INDEX_ENV] = String(input.childIndex);
	}
	if (input.mcpDirectTools?.length) {
		env.MCP_DIRECT_TOOLS = input.mcpDirectTools.join(",");
	} else {
		env.MCP_DIRECT_TOOLS = "__none__";
	}
	if (input.structuredOutput) {
		env[STRUCTURED_OUTPUT_CAPTURE_ENV] = input.structuredOutput.outputPath;
		env[STRUCTURED_OUTPUT_SCHEMA_ENV] = input.structuredOutput.schemaPath;
	}
	if (input.steerInboxDir) {
		env[SUBAGENT_STEER_INBOX_ENV] = input.steerInboxDir;
	}
	if (input.steerCapabilityPath) env[SUBAGENT_STEER_CAPABILITY_ENV] = input.steerCapabilityPath;
	if (input.steerAckDir) env[SUBAGENT_STEER_ACK_DIR_ENV] = input.steerAckDir;
	const encodedToolBudget = encodeToolBudgetEnv(input.toolBudget);
	if (encodedToolBudget) env[TOOL_BUDGET_ENV] = encodedToolBudget;
	const encodedChildWatchdog = encodeChildWatchdogConfig(input.childWatchdog);
	// Set or clear it: callers spread this env over process.env, so a grandchild without a config
	// of its own would otherwise inherit this child's. An empty value decodes to no config.
	env[CHILD_WATCHDOG_CONFIG_ENV] = encodedChildWatchdog ?? "";

	env[SUBAGENT_PARENT_SESSION_ENV] = input.parentSessionId ?? process.env[SUBAGENT_PARENT_SESSION_ENV] ?? "";

	return { args, env, tempDir, toolDiagnosticPath };
}

export const parseParentPathEnv = parseNestedPathEnv;

export function cleanupTempDir(tempDir: string | null | undefined): void {
	if (!tempDir) return;
	try {
		fs.rmSync(tempDir, { recursive: true, force: true });
	} catch {
		// Temp cleanup is best effort.
	}
}
