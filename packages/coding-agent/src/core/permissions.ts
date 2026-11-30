/**
 * lunR: permission modes (YOLO / Auto / Ask / Read-only).
 *
 * Per-session only, with a configurable default for new sessions.
 *
 * - yolo: auto-approve tools; the agent may still ask questions.
 * - auto: like yolo, but AgentSession sends risky calls to a review model
 *         first (see auto-review.ts), and rollback is force-enabled for the session.
 * - ask: asks the user before every call read-only mode would block, and before
 *        fetch_content, web_search and browser navigation send a URL or query out.
 *        Without an approval channel such calls are blocked.
 * - read-only: mutating tools are hard-blocked.
 *
 * Allow and deny rules (permission-rules.ts) arrive through GateOptions. Deny
 * rules block in every mode; allow rules skip the ask-mode question and, in
 * AgentSession, the auto review. Neither overrides protected targets or read-only.
 *
 * The gate is wired into `installToolCallHooks` (`core/tool-call-hooks.ts`) before
 * the awaited `host.toolCallGates` loop, which can also request host approval.
 *
 * "Autonomous" (no questions, AUTONOMOUS_ADDENDUM) is a separate per-session
 * flag for /goal, subagents and ACP Autonomous, not a mode.
 *
 * State (mode + session-scoped approvals) is keyed by session id so
 * concurrent gateway chats do not share permission decisions.
 */

import { computerPolicy } from "./computer-use/policy.ts";
import { credentialArgsReason, credentialBashReason } from "./credential-files.ts";
import { effectiveLargeSubagentLaunchCountForTurn, LARGE_SUBAGENT_LAUNCH_THRESHOLD } from "./large-subagent-launch.ts";
import { type CompiledPermissionRules, PATH_TOOLS, suggestAllowRule } from "./permission-rules.ts";
import { readOnlyModeBlockReason } from "./plan-mode.ts";
import { protectedTargetWriteReason } from "./protected-targets.ts";
import { resolveToCwd } from "./tools/path-utils.ts";

export {
	GLOBAL_AGENTS_FILE_WRITE_BLOCK_REASON,
	MEMORY_FILE_DIRECT_WRITE_BLOCK_REASON,
	SETTINGS_FILE_DIRECT_WRITE_BLOCK_REASON,
} from "./protected-targets.ts";

/** Shift+Tab cycle order: each step is stricter than the last, then it wraps to yolo. */
export const PERMISSION_MODES = ["yolo", "auto", "ask", "read-only"] as const;
export type PermissionMode = (typeof PERMISSION_MODES)[number];

/** The name the TUI shows and accepts for a mode: read-only is `read` there. */
export function permissionModeLabel(mode: PermissionMode): string {
	return mode === "read-only" ? "read" : mode;
}

export function nextPermissionMode(current: PermissionMode): PermissionMode {
	const i = PERMISSION_MODES.indexOf(current);
	return PERMISSION_MODES[(i + 1) % PERMISSION_MODES.length];
}

/** True when the session is read-only. */
export function isReadOnlyModeActive(sessionId?: string): boolean {
	return getPermissionMode(sessionId) === "read-only";
}

/**
 * Destination mode when leaving a read-only planning session.
 * Explicit Shift+Tab or `/mode` picks do not use this.
 */
export function restorePermissionModeAfterPlan(
	previous: PermissionMode | undefined,
	defaultMode: PermissionMode,
): PermissionMode {
	if (previous && previous !== "read-only") return previous;
	return defaultMode;
}

export interface ApprovalRequest {
	toolName: string;
	/** "large-subagent-launch", "plan", "auto-review" or "ask" approval. */
	action: string;
	detail: string;
	/** "large-subagent-launch" for aggregate child confirmation, "plan" for the
	 *  present_plan plan-approval prompt — the UI renders a dedicated dialog
	 *  for each instead of the generic tool dialog. "auto-review" asks the user to
	 *  decide an action after auto mode's review model kept blocking. "tool" is
	 *  ask mode's question before one call that changes state. */
	kind?: "large-subagent-launch" | "plan" | "auto-review" | "tool";
	/** Heading for a "tool" question. */
	title?: string;
	/** False when a "tool" question has no "for this session" answer. */
	allowSession?: boolean;
	/** Allow rule an "always" answer saves; absent when no rule can cover the call. */
	rule?: string;
}

/** "always" also saves the request's `rule`; channels that can't save rules never return it. */
export type ApprovalDecision = "once" | "session" | "always" | "reject";
/** Handlers may return a bare decision string, a reject carrying user feedback
 *  that becomes the block reason the model sees, or an approve carrying optional
 *  feedback (plan approval with comments). */
export type ApprovalResponse =
	| ApprovalDecision
	| { decision: "reject"; feedback: string }
	| { decision: "approve"; feedback?: string };

/** Read-only tools that never need approval. ACP extends this list for its client approval gate. */
export const READ_ONLY_TOOLS: ReadonlySet<string> = new Set([
	"read",
	"grep",
	"find",
	"ls",
	// Reads or stops a job that a bash call started; that call already passed every gate.
	"bash_job",
	"web_search",
	"fetch_content",
	"get_search_content",
	"code_overview",
	"ast_search",
	"lsp_diagnostics",
	"lsp_hover",
	"lsp_definition",
	"lsp_references",
	"lsp_symbols",
	"lsp_code_actions",
	"lsp_completions",
	"lsp_rename",
	"memory_load",
	"subagent_wait",
	"pr_watch",
	"subagent_supervisor",
	"intercom",
	"contact_supervisor",
	"present_plan",
	"structured_output",
	"load_tools",
]);

export const NO_HANDLER_REASON = "Approval channel unavailable.";
/** An approval channel rejects with this when nobody answered a plan prompt in time. */
export const PLAN_APPROVAL_TIMEOUT_REASON = "Plan approval timed out.";
export const LARGE_SUBAGENT_LAUNCH_REJECT_REASON = "Large subagent launch rejected by user.";
export const ASK_REJECT_REASON = "The user rejected this call.";
/** An approval channel rejects with this when nobody answered a tool question in time. */
export const APPROVAL_TIMEOUT_REASON = "Approval request timed out";

/** Tools that only update lunR's own state: auto mode doesn't review them and ask mode doesn't ask. */
export const REVIEW_FREE_TOOLS: ReadonlySet<string> = new Set(["todo", "goal_complete", "goal_blocked"]);
/**
 * Tools whose own run can change the permission mode (a plan approval leaves read-only mode, a
 * finished goal restores the mode it started in). They are ordered like state-changing calls, so
 * every later call in the same message is decided under the mode they leave behind.
 */
export const MODE_SWITCHING_TOOLS: ReadonlySet<string> = new Set(["present_plan", "goal_complete", "goal_blocked"]);
export const NO_LARGE_SUBAGENT_LAUNCH_HANDLER_REASON = "Large subagent launch blocked: no approval channel available.";
const LARGE_SUBAGENT_LAUNCH_ACTION = "large-subagent-launch";

interface PermissionContext {
	allowApprovals?: boolean;
	mode: PermissionMode;
	/** Set for /goal, subagents and ACP Autonomous: work without asking the user. */
	autonomous?: boolean;
	approvals: Set<string>;
}

const contexts = new Map<string, PermissionContext>();
let defaultContext: PermissionContext = { mode: "yolo", approvals: new Set() };
let approvalHandler: ((req: ApprovalRequest) => Promise<ApprovalResponse>) | undefined;
/** One aggregate prompt covers every sibling SINGLE `subagent` on the same assistant message. */
const turnLargeLaunchDecisions = new WeakMap<object, { decision: ApprovalDecision; feedback?: string }>();

function getContext(sessionId?: string): PermissionContext {
	if (!sessionId) return defaultContext;
	return contexts.get(sessionId) ?? defaultContext;
}

export function createPermissionContext(
	sessionId: string,
	mode: PermissionMode = defaultContext.mode,
	allowApprovals = true,
): void {
	contexts.set(sessionId, { mode, allowApprovals, approvals: new Set() });
}

/** Initialize shared session defaults without replacing caller-owned approval policy or grants. */
export function initializePermissionContext(
	sessionId: string,
	mode: PermissionMode = defaultContext.mode,
	overrideMode?: PermissionMode,
): void {
	if (!contexts.has(sessionId)) createPermissionContext(sessionId, mode);
	if (overrideMode !== undefined) setPermissionMode(overrideMode, sessionId);
}

export function deletePermissionContext(sessionId: string): void {
	contexts.delete(sessionId);
}

export function getPermissionMode(sessionId?: string): PermissionMode {
	return getContext(sessionId).mode;
}

export function setPermissionMode(mode: PermissionMode, sessionId?: string): void {
	getContext(sessionId).mode = mode;
}

/** Marks a session as working without asking the user, which also skips the large-launch confirmation. */
export function setPermissionAutonomous(autonomous: boolean, sessionId?: string): void {
	getContext(sessionId).autonomous = autonomous;
}

export function resetPermissions(defaultMode: PermissionMode = "yolo", sessionId?: string): void {
	if (sessionId) {
		contexts.set(sessionId, { mode: defaultMode, approvals: new Set() });
	} else {
		defaultContext = { mode: defaultMode, approvals: new Set() };
	}
}

export function registerApprovalHandler(fn: ((req: ApprovalRequest) => Promise<ApprovalResponse>) | undefined): void {
	approvalHandler = fn;
}

/** Model-facing result texts for the present_plan tool. */
export const PLAN_APPROVED_TEXT = "Plan approved — implement it now.";
export const PLAN_DECLINED_TEXT = "Plan declined — revise the plan and call present_plan again.";
export const PLAN_PASS_THROUGH_TEXT = "Plan presented. The user will review and reply.";

/** lunr: map an approval response to the model-facing present_plan result text. */
export function planApprovalResultText(resp: ApprovalResponse): string {
	const decision = typeof resp === "string" ? resp : resp.decision;
	const feedback = typeof resp === "string" ? undefined : resp.feedback?.trim();
	if (decision === "reject") {
		return feedback
			? `Plan declined: ${feedback} — revise the plan and call present_plan again.`
			: PLAN_DECLINED_TEXT;
	}
	return feedback ? `Plan approved with feedback: ${feedback} — implement it now.` : PLAN_APPROVED_TEXT;
}

/**
 * lunr: present_plan approval request. Unlike the aggregate launch gate
 * this fails OPEN when no approval handler is registered (or none is reachable,
 * e.g. a gateway turn without a chat context): headless sessions have no one to
 * show the dialog to, so the plan is presented and the user replies in chat
 * instead of deadlocking the turn. A prompt nobody answered in time
 * (PLAN_APPROVAL_TIMEOUT_REASON) reads the same way, not as a decline.
 * Everything else keeps fail-closed.
 */
/**
 * Asks the user to decide an action auto mode's reviewer kept blocking or couldn't review.
 * Returns undefined when no approval channel exists, so the caller keeps the block.
 */
export async function requestAutoReviewDecision(
	request: { toolName: string; detail: string },
	sessionId?: string,
): Promise<"allow" | "reject" | undefined> {
	const ctx = getContext(sessionId);
	if (!approvalHandler || ctx.allowApprovals === false) return undefined;
	const response = await approvalHandler({
		toolName: request.toolName,
		action: "auto-review",
		detail: request.detail,
		kind: "auto-review",
	});
	const decision = typeof response === "string" ? response : response.decision;
	return decision === "reject" ? "reject" : "allow";
}

export async function requestPlanApproval(summary: string): Promise<string> {
	if (!approvalHandler) return PLAN_PASS_THROUGH_TEXT;
	let resp: ApprovalResponse;
	try {
		resp = await approvalHandler({ toolName: "present_plan", action: "plan", detail: summary, kind: "plan" });
	} catch (err) {
		const message = err instanceof Error ? err.message : "approval request failed";
		if (message === NO_HANDLER_REASON || message === PLAN_APPROVAL_TIMEOUT_REASON) return PLAN_PASS_THROUGH_TEXT;
		return `Plan declined: ${message} — revise the plan and call present_plan again.`;
	}
	return planApprovalResultText(resp);
}

export function clearSessionApprovals(sessionId?: string): void {
	getContext(sessionId).approvals.clear();
}

/** Test seam: remove every per-session context and restore the default. */
export function resetAllPermissionContexts(): void {
	contexts.clear();
	defaultContext = { mode: "yolo", approvals: new Set() };
	approvalHandler = undefined;
}

/** Appended to the system prompt while auto mode is active. */
export const AUTONOMOUS_ADDENDUM =
	"You are running fully autonomously. Do not ask the user questions or wait for confirmation; make reasonable decisions and complete the task end-to-end.";

function protectedFileWriteReason(toolName: string, input: Record<string, unknown>, cwd: string): string | undefined {
	if (toolName !== "edit" && toolName !== "write" && toolName !== "code_rewrite") return undefined;
	if (typeof input.path !== "string" || !input.path) return undefined;
	return protectedTargetWriteReason(input.path, cwd);
}

/**
 * lunR's saved logins stay out of every tool call in every mode, built-in, extension and MCP alike,
 * because each call's arguments are scanned here; see credential-files.ts.
 */
function credentialToolReason(toolName: string, input: Record<string, unknown>, cwd: string): string | undefined {
	const reason = credentialArgsReason(input, cwd);
	if (reason || toolName !== "bash" || typeof input.command !== "string") return reason;
	return credentialBashReason(input.command, cwd);
}

interface RequestedChildLaunch {
	description: string;
	permissions: "full" | "read-only";
	/** The child's `output` (its own or inherited) asks lunR to write its result to a file. */
	writesOutput: boolean;
}

function collectRequestedChildLaunches(
	value: unknown,
	launches: RequestedChildLaunch[],
	inheritedOutput = false,
): void {
	if (!value || typeof value !== "object" || Array.isArray(value)) return;
	const input = value as Record<string, unknown>;
	const writesOutput =
		input.output === undefined
			? inheritedOutput
			: input.output !== false && input.output !== "false" && input.output !== "";
	if (typeof input.task === "string" && input.task.trim()) {
		launches.push({
			writesOutput,
			description:
				typeof input.description === "string" && input.description.trim()
					? input.description.trim()
					: input.task.trim(),
			permissions: input.permissions === "read-only" ? "read-only" : "full",
		});
		return;
	}
	for (const key of ["tasks", "chain", "parallel"] as const) {
		const children = input[key];
		if (Array.isArray(children)) {
			for (const child of children) collectRequestedChildLaunches(child, launches, writesOutput);
		} else if (key === "parallel") {
			collectRequestedChildLaunches(children, launches, writesOutput);
		}
	}
}

function getRequestedChildLaunches(input: Record<string, unknown>): RequestedChildLaunch[] {
	const launches: RequestedChildLaunch[] = [];
	collectRequestedChildLaunches(input, launches);
	return launches;
}

export interface GateOptions {
	/** Global preference for aggregate confirmation. Defaults to enabled. */
	confirmLargeSubagentLaunches?: boolean;
	/** Settings allow and deny rules. */
	rules?: CompiledPermissionRules;
	/** Saves an allow rule to global settings after an "always" answer. */
	saveAllowRule?: (rule: string) => void;
	/** Assistant message that issued this tool call. Same-turn sibling SINGLE
	 *  `subagent` calls count toward the aggregate threshold. */
	assistantMessage?: {
		content?: ReadonlyArray<{ type?: string; name?: string; arguments?: unknown }>;
	};
}

function firstTaskText(value: unknown): string {
	if (typeof value === "string" && value.trim()) return sanitizeDetail(value);
	return "";
}

/** First task text of a parallel fan-out or sibling SINGLE, used as the dialog summary. */
function largeLaunchTaskSummary(
	input: Record<string, unknown>,
	assistantMessage?: GateOptions["assistantMessage"],
): string {
	if (Array.isArray(input.tasks)) {
		for (const task of input.tasks) {
			const text = task && typeof task === "object" ? firstTaskText((task as { task?: unknown }).task) : "";
			if (text) return text;
		}
	}
	const own = firstTaskText(input.task);
	if (own) return own;
	for (const block of assistantMessage?.content ?? []) {
		if (block.type !== "toolCall" || block.name !== "subagent") continue;
		const args =
			block.arguments && typeof block.arguments === "object" && !Array.isArray(block.arguments)
				? (block.arguments as Record<string, unknown>)
				: undefined;
		const text = firstTaskText(args?.task);
		if (text) return text;
	}
	return "";
}

/**
 * when confirmation is enabled, launches above the large-launch threshold
 * require approval in yolo, including aggregate same-turn single calls.
 * auto (where the reviewer checks launches) and autonomous sessions bypass
 * confirmation. enabled confirmation fails closed without a handler.
 */
async function gateLargeSubagentLaunch(
	input: Record<string, unknown>,
	ctx: PermissionContext,
	options?: GateOptions,
): Promise<{ block: true; reason: string } | undefined> {
	if (ctx.mode === "auto" || ctx.autonomous) return undefined;
	if (options?.confirmLargeSubagentLaunches === false) return undefined;
	const count = effectiveLargeSubagentLaunchCountForTurn(input, options?.assistantMessage);
	if (count <= LARGE_SUBAGENT_LAUNCH_THRESHOLD) return undefined;
	if (ctx.approvals.has(LARGE_SUBAGENT_LAUNCH_ACTION)) return undefined;

	const turnKey = options?.assistantMessage;
	const cached = turnKey ? turnLargeLaunchDecisions.get(turnKey) : undefined;
	if (cached) {
		if (cached.decision === "reject") {
			return {
				block: true,
				reason: cached.feedback
					? `${LARGE_SUBAGENT_LAUNCH_REJECT_REASON} ${cached.feedback}`
					: LARGE_SUBAGENT_LAUNCH_REJECT_REASON,
			};
		}
		return undefined;
	}

	if (!approvalHandler || ctx.allowApprovals === false) {
		return { block: true, reason: NO_LARGE_SUBAGENT_LAUNCH_HANDLER_REASON };
	}

	const summary = largeLaunchTaskSummary(input, options?.assistantMessage);
	const siblingLaunches = (options?.assistantMessage?.content ?? []).flatMap((block) => {
		if (block.type !== "toolCall" || block.name !== "subagent") return [];
		const args =
			block.arguments && typeof block.arguments === "object" && !Array.isArray(block.arguments)
				? (block.arguments as Record<string, unknown>)
				: undefined;
		return args ? getRequestedChildLaunches(args) : [];
	});
	const launches = siblingLaunches.length > 0 ? siblingLaunches : getRequestedChildLaunches(input);
	const launchSummary = launches
		.map((launch) => `${launch.description}\npermissions: ${launch.permissions}`)
		.join("\n");
	let resp: ApprovalResponse;
	try {
		resp = await approvalHandler({
			toolName: "subagent",
			action: LARGE_SUBAGENT_LAUNCH_ACTION,
			detail: `large subagent launch (${count} children)${launchSummary || summary ? `\n${launchSummary || summary}` : ""}`,
			kind: "large-subagent-launch",
		});
	} catch (err) {
		const message = err instanceof Error ? err.message : NO_LARGE_SUBAGENT_LAUNCH_HANDLER_REASON;
		return { block: true, reason: message };
	}

	const rawDecision = typeof resp === "string" ? resp : resp.decision;
	const decision: ApprovalDecision = rawDecision === "approve" ? "once" : rawDecision;
	const feedback = typeof resp === "string" ? undefined : resp.feedback?.trim();
	if (turnKey) {
		turnLargeLaunchDecisions.set(turnKey, { decision, ...(feedback ? { feedback } : {}) });
	}
	if (decision === "session") {
		ctx.approvals.add(LARGE_SUBAGENT_LAUNCH_ACTION);
		return undefined;
	}
	if (decision === "reject") {
		return {
			block: true,
			reason: feedback ? `${LARGE_SUBAGENT_LAUNCH_REJECT_REASON} ${feedback}` : LARGE_SUBAGENT_LAUNCH_REJECT_REASON,
		};
	}
	return undefined;
}

function sanitizeDetail(value: unknown): string {
	const text = String(value ?? "").trim();
	return text.length > 200 ? `${text.slice(0, 200)}…` : text;
}

/** The non-empty trimmed strings among `values` and the arrays in it, without repeats. */
function texts(...values: unknown[]): string[] {
	const found = values.flat().filter((value): value is string => typeof value === "string");
	return [...new Set(found.map((value) => value.trim()).filter(Boolean))];
}

/**
 * What a web call sends off the machine, read the way the tool reads its arguments: fetch_content's
 * URLs (`urls` wins over `url`), web_search's queries (`queries` wins over `query`), or the URL a
 * browser navigation or new tab opens. Undefined for any other call. Read-only mode lets these run.
 */
function webRequest(toolName: string, input: Record<string, unknown>): string[] | undefined {
	let sent: string[] = [];
	if (toolName === "fetch_content") {
		sent = texts(input.urls);
		if (sent.length === 0) sent = texts(input.url);
	} else if (toolName === "web_search") {
		sent = Array.isArray(input.queries) ? texts(input.queries) : texts(input.query);
	} else if (
		toolName === "browser" &&
		(input.action === "navigate" || (input.action === "tabs" && input.operation === "create"))
	) {
		sent = texts(input.url);
	}
	return sent.length > 0 ? sent : undefined;
}

/** `text` as an http(s) URL, else undefined (a local path, `file://`, no scheme). */
function webUrl(text: string): URL | undefined {
	try {
		const url = new URL(text);
		return url.protocol === "http:" || url.protocol === "https:" ? url : undefined;
	} catch {
		return undefined;
	}
}

/**
 * What a session approval covers, as keys that must all be approved: the exact command, the exact
 * file, every origin a fetch_content or browser call opens, or web_search as a whole. Empty means no
 * session answer: one subagent, browser action, MCP or cron call says nothing about the next one,
 * and a fetch_content entry that is not an http(s) URL (a local video goes to a video service) has
 * no host to approve, nor does a fetch_content `prompt`.
 */
function askApprovalKeys(toolName: string, input: Record<string, unknown>, cwd: string): string[] {
	if (toolName === "bash" && typeof input.command === "string") return [`ask:bash:${input.command.trim()}`];
	if (PATH_TOOLS.has(toolName) && typeof input.path === "string" && input.path) {
		return [`ask:${toolName}:${resolveToCwd(input.path, cwd)}`];
	}
	if (toolName === "web_search") return ["ask:web_search"];
	const sent = webRequest(toolName, input);
	// A video prompt is free text sent to a video service, so an answer for the host can't cover it.
	if (!sent || (toolName === "fetch_content" && texts(input.prompt).length > 0)) return [];
	// `origin` is scheme, host and port, so a session answer for one port doesn't cover another.
	const origins = sent.flatMap((text) => webUrl(text)?.origin ?? []);
	return origins.length === sent.length ? origins.map((origin) => `ask:${toolName}:${origin}`) : [];
}

/** Characters of a web question's detail shown before the count of the rest; the TUI dialog cuts at 500. */
const WEB_DETAIL_SHOWN = 400;

/**
 * What a web call sends besides its URLs or queries: fetch_content's video `prompt` and `model`, and
 * web_search's `domainFilter`.
 */
function webExtras(toolName: string, input: Record<string, unknown>): string[] {
	if (toolName === "fetch_content") {
		return [
			...texts(input.prompt).map((text) => `prompt: ${text}`),
			...texts(input.model).map((text) => `model: ${text}`),
		];
	}
	const domains = toolName === "web_search" ? texts(input.domainFilter) : [];
	return domains.length > 0 ? [`domains: ${domains.join(", ")}`] : [];
}

/**
 * The start of what a web call sends and how many characters are not shown, short enough that the
 * dialog keeps the title (with the hosts) and the start of the first URL or query on one screen.
 */
function webQuestionDetail(lines: string[]): string {
	const text = lines.join("\n");
	const hidden = text.length - WEB_DETAIL_SHOWN;
	return hidden > 0 ? `${text.slice(0, WEB_DETAIL_SHOWN)}… (${hidden} more characters not shown)` : text;
}

function askQuestion(toolName: string, input: Record<string, unknown>): { title: string; detail: string } {
	const sent = webRequest(toolName, input);
	if (sent) {
		const hosts = [...new Set(sent.flatMap((text) => webUrl(text)?.host ?? []))];
		const to = hosts.length > 0 ? ` to ${hosts.join(", ")}` : "";
		const title =
			toolName === "web_search"
				? `Allow web_search? It sends ${sent.length === 1 ? "this query" : `these ${sent.length} queries`} to the search provider. Approving for this session allows every later search.`
				: `Allow ${toolName}? It sends ${sent.length === 1 ? "this URL" : `these ${sent.length} URLs`}${to}.`;
		return { title, detail: webQuestionDetail([...sent, ...webExtras(toolName, input)]) };
	}
	if (toolName === "subagent") {
		const launches = getRequestedChildLaunches(input);
		const children = launches.filter((child) => child.permissions === "full");
		const writers = launches.filter((child) => child.writesOutput);
		if (children.length === 0 && writers.length > 0) {
			return {
				title:
					launches.length === 1
						? "Launch a read-only subagent that saves its result to a file? lunR writes the file, replacing any file there."
						: "Launch read-only subagents that save their results to files? lunR writes the files, replacing any files there.",
				detail: sanitizeDetail(writers.map((child) => child.description).join("\n")),
			};
		}
		if (children.length === 0) {
			return {
				// Steering or resuming may target a read-only child, so don't claim it runs commands.
				title: `Allow subagent ${String(input.action)}? It changes what a child does or when it runs.`,
				detail: sanitizeDetail(JSON.stringify(input)),
			};
		}
		return {
			title:
				children.length === 1
					? "Launch a full-access subagent? It runs commands and edits files without asking you."
					: `Launch ${children.length} full-access subagents? They run commands and edit files without asking you.`,
			detail: sanitizeDetail(children.map((child) => child.description).join("\n")),
		};
	}
	const detail =
		toolName === "bash"
			? input.command
			: typeof input.path === "string"
				? input.path
				: JSON.stringify(input, null, 1);
	return { title: `Allow ${toolName}?`, detail: String(detail ?? "").slice(0, 2000) };
}

/** Why an ask-mode call did not run when nobody could answer, and how the model and the user can proceed. */
function askUnansweredReason(toolName: string, why: string, rule: string | undefined): string {
	return `Ask mode needs the user's approval for this ${toolName} call, and ${why}, so it did not run. Tell the user what you need to run. They can allow it with ${rule ? `the rule "${rule}"` : `a "${toolName}" rule`} in permissions.allow in settings.json, or switch to yolo or auto mode.`;
}

/**
 * Ask mode: a call read-only mode would block runs only after the user allows it, an allow rule
 * covers it or an earlier "this session" answer covers it. Without an approval channel (print
 * mode, cron, a subagent, an RPC or SDK session without a handler) it is blocked with a reason
 * that says how to proceed. lunR's bookkeeping tools never ask.
 */
/**
 * True when ask mode asks before this call: whatever read-only mode would block, a web call that
 * sends a URL or query off the machine (`webRequest`), and a launch whose read-only child saves
 * `output`, a write lunR makes for it.
 */
function askModeAsks(toolName: string, input: Record<string, unknown>, cwd: string): boolean {
	if (REVIEW_FREE_TOOLS.has(toolName)) return false;
	if (readOnlyModeBlock(toolName, input, cwd)) return true;
	if (webRequest(toolName, input)) return true;
	return toolName === "subagent" && getRequestedChildLaunches(input).some((child) => child.writesOutput);
}

async function gateAskMode(
	toolName: string,
	input: Record<string, unknown>,
	cwd: string,
	ctx: PermissionContext,
	options?: GateOptions,
): Promise<{ block: true; reason: string } | undefined> {
	if (!askModeAsks(toolName, input, cwd)) return undefined;
	if (options?.rules?.allowed(toolName, input)) return undefined;
	const keys = askApprovalKeys(toolName, input, cwd);
	if (keys.length > 0 && keys.every((key) => ctx.approvals.has(key))) return undefined;
	const rule = suggestAllowRule(toolName, input, cwd);
	if (!approvalHandler || ctx.allowApprovals === false) {
		return { block: true, reason: askUnansweredReason(toolName, "nobody can answer in this session", rule) };
	}
	const question = askQuestion(toolName, input);
	let resp: ApprovalResponse;
	try {
		resp = await approvalHandler({
			toolName,
			action: "ask",
			kind: "tool",
			title: question.title,
			detail: question.detail,
			allowSession: keys.length > 0,
			...(rule && options?.saveAllowRule ? { rule } : {}),
		});
	} catch (err) {
		const message = err instanceof Error ? err.message : NO_HANDLER_REASON;
		if (message === NO_HANDLER_REASON) {
			return { block: true, reason: askUnansweredReason(toolName, "nobody can answer in this chat", rule) };
		}
		if (message === APPROVAL_TIMEOUT_REASON) {
			return { block: true, reason: askUnansweredReason(toolName, "nobody answered the question in time", rule) };
		}
		return { block: true, reason: message };
	}
	const decision = typeof resp === "string" ? resp : resp.decision;
	if (decision === "reject") {
		const feedback = typeof resp === "string" ? undefined : resp.feedback?.trim();
		return {
			block: true,
			reason: feedback
				? `${ASK_REJECT_REASON} Their feedback: ${feedback}`
				: `${ASK_REJECT_REASON} Don't retry it; ask the user how to proceed.`,
		};
	}
	if (decision === "always" && rule) options?.saveAllowRule?.(rule);
	if (decision === "session" || decision === "always") for (const key of keys) ctx.approvals.add(key);
	return undefined;
}

/**
 * Returns a block result when the tool call should be blocked, else undefined.
 * Protected targets and deny rules block first. Read-only tools pass, except
 * that ask mode asks before a web call sends a URL or query out.
 * YOLO and Auto pass mutating tools. Ask mode asks before them. Read-only
 * mode hard-blocks mutating tools without prompting.
 */
export async function gateToolCall(
	toolName: string,
	input: Record<string, unknown>,
	cwd: string,
	sessionId?: string,
	options?: GateOptions,
): Promise<{ block: true; reason: string } | undefined> {
	const ctx = getContext(sessionId);
	if (toolName.startsWith("computer_")) {
		try {
			computerPolicy(toolName, input);
		} catch (error) {
			return { block: true, reason: String(error) };
		}
	}
	const protectedWriteReason = protectedFileWriteReason(toolName, input, cwd);
	if (protectedWriteReason) {
		return { block: true, reason: protectedWriteReason };
	}
	const credentialReason = credentialToolReason(toolName, input, cwd);
	if (credentialReason) return { block: true, reason: credentialReason };
	const denial = options?.rules?.denied(toolName, input);
	if (denial) {
		return {
			block: true,
			reason: denial.uncheckable
				? `This command is too complex to check against the deny rule "${denial.rule}" in settings (it nests shells or wrappers too deeply, or costs too much to match), so the rule blocks it. Run its parts as simpler commands.`
				: `The deny rule "${denial.rule}" in settings blocks this call. Don't reach the same result another way; tell the user what you need.`,
		};
	}
	// Ask mode also asks before the web tools on this list send a URL or query out.
	if (READ_ONLY_TOOLS.has(toolName) && !(ctx.mode === "ask" && webRequest(toolName, input))) return undefined;

	if (ctx.mode === "read-only") return readOnlyModeBlock(toolName, input, cwd);
	if (ctx.mode === "ask") {
		const askBlock = await gateAskMode(toolName, input, cwd, ctx, options);
		if (askBlock) return askBlock;
		// The ask question already named the children, so a large launch asks only once.
		if (toolName === "subagent" && askModeAsks(toolName, input, cwd)) return undefined;
	}
	if (toolName === "subagent") {
		const launchResult = await gateLargeSubagentLaunch(input, ctx, options);
		if (launchResult) return launchResult;
	}
	return undefined;
}

/**
 * Read-only mode's verdict for one tool call. ACP reuses it when the client
 * switches to read-only while an approval for that call is still open.
 */
export function readOnlyModeBlock(
	toolName: string,
	input: Record<string, unknown>,
	cwd?: string,
): { block: true; reason: string } | undefined {
	if (READ_ONLY_TOOLS.has(toolName)) return undefined;
	const reason = readOnlyModeBlockReason(toolName, input, cwd);
	if (reason) return { block: true, reason };
	if (toolName === "mcp") {
		if (input.tool || input.connect || (input.action && input.action !== "ui-messages")) {
			return { block: true, reason: "Read-only mode blocks MCP tool calls, connections, and authentication." };
		}
		return undefined;
	}
	if (toolName === "subagent") {
		const action = input.action;
		if (
			getRequestedChildLaunches(input).some((child) => child.permissions === "full") ||
			action === "resume" ||
			action === "steer" ||
			action === "append-step" ||
			action === "schedule" ||
			action === "schedule-cancel"
		) {
			return {
				block: true,
				reason: "Read-only mode cannot launch full-access children or change running children.",
			};
		}
		return undefined;
	}
	if (toolName.startsWith("computer_")) return undefined;
	if (toolName === "bash" || toolName === "browser" || toolName === "code_rewrite") return undefined;
	return { block: true, reason: `Read-only mode cannot verify that ${toolName} is safe.` };
}
