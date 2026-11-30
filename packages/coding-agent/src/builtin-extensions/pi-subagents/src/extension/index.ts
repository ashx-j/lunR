/**
 * Subagent Tool
 *
 * Full-featured subagent with foreground and async modes.
 * - Async (default): Background execution, emits events when done
 * - Foreground (async:false or clarify:true): Streams output, renders markdown, tracks usage
 *
 * Modes: single (agent + task), parallel (tasks[]), chain (chain[] with {previous})
 *
 * Config file: ~/.lunr/agent/extensions/subagent/config.json
 *   { "maxSubagentDepth": 1, "intercomBridge": { "mode": "always", "instructionFile": "./intercom-bridge.md" }, "worktreeSetupHook": "./scripts/setup-worktree.mjs" }
 */

import { randomUUID } from "node:crypto";
import { createSubagentCancellation, registerSubagentCancellation } from "../../../../core/subagent-cancellation.ts";
import { ACP_SCHEDULING_DISABLED } from "../../../../modes/acp/policy.ts";
import { readAcpWorkerConfig } from "../../../../modes/acp/worker-config.ts";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import type { ExtensionAPI, ExtensionContext, Theme, ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { ToolRenderContext } from "../../../../core/extensions/types.ts";
import type { Static } from "typebox";
import { awaitWithAbort } from "../../../../utils/await-with-abort.ts";
import {
	Box,
	Container,
	Spacer,
	Text,
	truncateToWidth,
	visibleWidth,
	wrapTextWithAnsi,
	type Component,
} from "@earendil-works/pi-tui";

import { cleanupAllArtifactDirs, cleanupOldArtifacts, getArtifactsDir } from "../shared/artifacts.ts";
import { resolveCurrentSessionId } from "../shared/session-identity.ts";
import { cleanupOldChainDirs } from "../shared/settings.ts";
import {
	clearLegacyResultAnimationTimer,
	disposeSubagentWidget,
	renderSubagentResult,
	SUBAGENT_PAINT_INTERVAL_MS,
	subagentAnimSink,
} from "../tui/render.ts";
import { AcpSubagentParams, SubagentParams } from "./schemas.ts";
import { validateChainInput } from "./chain-validation.ts";
import type { createSubagentExecutor, SubagentParamsLike } from "../runs/foreground/subagent-executor.ts";
import { resolveSubagentRequestParams } from "../runs/foreground/request-params.ts";
import { createAsyncJobTracker } from "../runs/background/async-job-tracker.ts";
import { createResultWatcher } from "../runs/background/result-watcher.ts";
import { createScheduledRunManager } from "../runs/background/scheduled-runs.ts";
import {
	isAsyncSubagentExecution,
	normalizeAsyncLaunchConfig,
	subagentLaunchRunsAsync,
} from "../runs/background/top-level-async.ts";
import { registerSlashCommands } from "../slash/slash-commands.ts";
import { registerPromptTemplateDelegationBridge } from "../slash/prompt-template-bridge.ts";
import { registerMainWatchdog } from "../watchdog/register-main.ts";
import { registerSlashSubagentBridge } from "../slash/slash-bridge.ts";
import { createNativeSupervisorChannel, registerSupervisorRenderers } from "../intercom/native-supervisor-channel.ts";
import { renderCommunicationCall, renderCommunicationResult } from "../tui/communication.ts";
import { registerSubagentRpcBridge } from "./rpc.ts";
import {
	clearSlashSnapshots,
	getSlashRenderableSnapshot,
	resolveSlashMessageDetails,
	restoreSlashFinalSnapshots,
	type SlashMessageDetails,
} from "../slash/slash-live-state.ts";
import { inspectSubagentStatus } from "../runs/background/run-status.ts";
import { resolveWaitToolConfig } from "../runs/background/subagent-wait.ts";
import { registerWaitTool } from "../runs/background/wait-tool.ts";
import { drainOutstandingWork } from "../runs/background/auto-drain.ts";
import registerSubagentNotify, {
	parseSubagentNotifyContent,
	type SubagentNotifyDetails,
} from "../runs/background/notify.ts";
import {
	formatSteeringNotice,
	handleSubagentSteeringNotice,
	SUBAGENT_STEERING_MESSAGE_TYPE,
	type SubagentSteeringMessageDetails,
} from "./steering-notices.ts";
import { controlNotificationKey } from "../runs/shared/subagent-control.ts";
import { SUBAGENT_CHILD_ENV } from "../runs/shared/pi-args.ts";

import { loadConfig } from "./config.ts";
import { buildSubagentToolDescription } from "./tool-description.ts";
import {
	type AsyncJobState,
	type Details,
	type SubagentState,
	ASYNC_DIR,
	childRowLabel,
	DEFAULT_ARTIFACT_CONFIG,
	RESULTS_DIR,
	SLASH_RESULT_TYPE,
	SLASH_TEXT_RESULT_TYPE,
	SUBAGENT_ASYNC_COMPLETE_EVENT,
	SUBAGENT_ASYNC_STARTED_EVENT,
	SUBAGENT_CONTROL_EVENT,
	SUBAGENT_STEERING_NOTICE_EVENT,
	WIDGET_KEY,
} from "../shared/types.ts";
import {
	clearPendingForegroundControlNotices,
	formatSubagentControlNotice,
	handleSubagentControlNotice,
	SUBAGENT_CONTROL_MESSAGE_TYPE,
	type SubagentControlMessageDetails,
} from "./control-notices.ts";

export { loadConfig } from "./config.ts";

/**
 * Derive subagent session base directory from parent session file.
 * If parent session is ~/.lunr/agent/sessions/abc123.jsonl,
 * returns ~/.lunr/agent/sessions/abc123/ as the base.
 * Callers add runId to create the actual session root: abc123/{runId}/
 * Falls back to a unique temp directory if no parent session.
 */
function getSubagentSessionRoot(parentSessionFile: string | null): string {
	if (parentSessionFile) {
		const baseName = path.basename(parentSessionFile, ".jsonl");
		const sessionsDir = path.dirname(parentSessionFile);
		return path.join(sessionsDir, baseName);
	}
	return fs.mkdtempSync(path.join(os.tmpdir(), "pi-subagent-session-"));
}

function expandTilde(p: string): string {
	return p.startsWith("~/") ? path.join(os.homedir(), p.slice(2)) : p;
}

/**
 * Create a directory and verify it is actually accessible.
 * On Windows with Azure AD/Entra ID, directories created shortly after
 * wake-from-sleep can end up with broken NTFS ACLs (null DACL) when the
 * cloud SID cannot be resolved without network connectivity. This leaves
 * the directory completely inaccessible to the creating user.
 */
function ensureAccessibleDir(dirPath: string): void {
	fs.mkdirSync(dirPath, { recursive: true });
	try {
		fs.accessSync(dirPath, fs.constants.R_OK | fs.constants.W_OK);
	} catch {
		try {
			fs.rmSync(dirPath, { recursive: true, force: true });
		} catch {
			// Best effort: retry mkdir/access even if cleanup fails.
		}
		fs.mkdirSync(dirPath, { recursive: true });
		fs.accessSync(dirPath, fs.constants.R_OK | fs.constants.W_OK);
	}
}

function isSlashResultRunning(result: { details?: Details }): boolean {
	return (
		result.details?.progress?.some((entry) => entry.status === "running") ||
		result.details?.results.some((entry) => entry.progress?.status === "running") ||
		false
	);
}

// Drives the inline running-indicator braille animation for foreground subagent
// results. Foreground runs receive progress only on child events, so the glyph
// (derived from progress fields) would freeze between events. While a result is
// running we tick a frame counter every 80ms; renderResult registers the
// running-glyph lines in state.animEntries (via subagentAnimSink) and the timer
// rewrites just those Text nodes + requests a repaint, instead of invalidate()-ing
// the whole tool component (a full renderSubagentResult rebuild 12.5x/s made the
// spinner laggy).
function subagentResultIsRunning(result: { details?: Details }): boolean {
	return (
		result.details?.progress?.some((entry) => entry.status === "running") ||
		result.details?.results.some((entry) => entry.progress?.status === "running") ||
		false
	);
}

function effectiveParallelTaskCount(tasks: Array<{ count?: unknown }> | undefined): number {
	if (!tasks || tasks.length === 0) return 0;
	return tasks.reduce((total, task) => {
		const count = typeof task.count === "number" && Number.isInteger(task.count) && task.count >= 1 ? task.count : 1;
		return total + count;
	}, 0);
}

function matchingActionJobs(state: SubagentState, requestedId: string): AsyncJobState[] {
	const jobs = new Map<string, AsyncJobState>();
	for (const job of state.asyncJobs.values()) jobs.set(job.asyncId, job);
	for (const job of state.fleetJobs?.values() ?? []) jobs.set(job.asyncId, job);
	const exact = jobs.get(requestedId);
	if (exact) return [exact];
	return [...jobs.values()].filter((job) => job.asyncId.startsWith(requestedId));
}

// The subagent tool's arguments as the schema types them (enums come through as strings).
type SubagentToolArgs = Static<typeof SubagentParams>;

export function resolveSubagentActionDisplayTitle(
	args: Pick<SubagentToolArgs, "id" | "runId" | "index">,
	state: SubagentState,
): string | undefined {
	const requestedId = (args.id || args.runId || "").trim();
	if (!requestedId) return undefined;
	const matches = matchingActionJobs(state, requestedId);
	if (matches.length !== 1) return undefined;
	const job = matches[0]!;
	const steps = job.steps ?? [];
	if (typeof args.index === "number" && Number.isInteger(args.index)) {
		const step = steps.find((candidate) => candidate.index === args.index) ?? steps[args.index];
		return step ? childRowLabel(step) : undefined;
	}
	if (steps.length === 1) return childRowLabel(steps[0]!);
	if (steps.length > 1) return `${job.mode ?? "subagent"} run`;
	if (job.agents?.length === 1) return job.agents[0];
	if (job.agents?.length) return `${job.mode ?? "subagent"} run`;
	return undefined;
}

export function renderSubagentCall(
	rawArgs: SubagentToolArgs,
	theme: Theme,
	// Partial: every field is optional and read with optional chaining.
	context:
		| Partial<Pick<ToolRenderContext<unknown, SubagentToolArgs>, "result" | "isPartial" | "expanded" | "isError">>
		| undefined,
	options?: { resolveActionTitle?: (args: SubagentToolArgs) => string | undefined },
): Component {
	const args = resolveSubagentRequestParams(rawArgs);
	if (args.action) {
		const details = context?.result?.details;
		const resultTitle =
			details && typeof details === "object" && "displayTitle" in details && typeof details.displayTitle === "string"
				? details.displayTitle
				: undefined;
		const resolvedTitle = resultTitle || options?.resolveActionTitle?.(args);
		const target = resolvedTitle || args.id || args.runId || "";
		if ((args.action === "steer" || args.action === "resume") && args.message) {
			return renderCommunicationCall(
				"subagent",
				args,
				theme,
				context,
				{ direction: "to", peer: resolvedTitle || "Subagent", kind: "steer", message: args.message },
				resolvedTitle,
			);
		}
		return new Text(
			`${theme.fg("toolTitle", theme.bold("subagent "))}${args.action}${target ? ` ${theme.fg("accent", target)}` : ""}`,
			0,
			0,
		);
	}
	const isParallel = (args.tasks?.length ?? 0) > 0;
	const parallelCount = effectiveParallelTaskCount(args.tasks as Array<{ count?: unknown }> | undefined);
	const asyncMark = subagentLaunchRunsAsync(args) ? `${theme.fg("warning", "async")} ` : "";
	if (args.chain?.length) {
		return new Text(
			`${theme.fg("toolTitle", theme.bold("subagent "))}${asyncMark}chain (${args.chain.length})`,
			0,
			0,
		);
	}
	if (isParallel) {
		return new Text(`${theme.fg("toolTitle", theme.bold("subagent "))}${asyncMark}parallel (${parallelCount})`, 0, 0);
	}
	const showDescription = !context?.result && !context?.isPartial && !context?.expanded && !context?.isError;
	const description = showDescription ? theme.fg("accent", args.description || args.task || "?") : "";
	const title = theme.fg("toolTitle", theme.bold("subagent"));
	const rest = [asyncMark.trim() ? theme.fg("warning", "async") : "", description].filter(Boolean).join(" ");
	return new Text(rest ? `${title} ${rest}` : title, 0, 0);
}

export function renderSubagentNotify(details: SubagentNotifyDetails, theme: Theme): Component {
	const status = typeof details?.status === "string" ? details.status : "";
	const icon =
		status === "completed"
			? theme.fg("success", "✓")
			: status === "failed"
				? theme.fg("error", "✗")
				: theme.fg("warning", "■");
	const title = details?.agent || "child";
	return new Text(`${icon} ${theme.bold(title)} ${theme.fg("dim", status)}`, 0, 0);
}

function ensureSubagentResultAnimation(context: {
	state: Record<string, unknown>;
	invalidate?: () => void;
	requestRender?: () => void;
}): void {
	const state = context.state as {
		subagentResultAnimationTimer?: ReturnType<typeof setInterval>;
		frame?: number;
		animEntries?: Array<{ text: Text; line: (frame: number, now: number) => string }>;
	};
	if (state.subagentResultAnimationTimer) return;
	if (typeof context.invalidate !== "function") return;
	if (state.frame === undefined) state.frame = 0;
	state.subagentResultAnimationTimer = setInterval(() => {
		state.frame = (state.frame ?? 0) + 1;
		try {
			const entries = state.animEntries;
			if (entries?.length && typeof context.requestRender === "function") {
				const now = Date.now();
				for (const entry of entries) entry.text.setText(entry.line(state.frame ?? 0, now));
				context.requestRender();
			} else {
				context.invalidate?.();
			}
		} catch {}
	}, SUBAGENT_PAINT_INTERVAL_MS);
}

function isSlashResultError(result: { details?: Details }): boolean {
	return (
		result.details?.results.some((entry) => entry.exitCode !== 0 && entry.progress?.status !== "running") || false
	);
}

function isStaleExtensionContextError(error: unknown): boolean {
	return error instanceof Error && error.message.includes("Extension context no longer active");
}

function rebuildSlashResultContainer(
	container: Container,
	result: AgentToolResult<Details>,
	options: { expanded: boolean },
	theme: ExtensionContext["ui"]["theme"],
): void {
	container.clear();
	container.addChild(new Spacer(1));
	const boxTheme = isSlashResultRunning(result)
		? "toolPendingBg"
		: isSlashResultError(result)
			? "toolErrorBg"
			: "toolSuccessBg";
	const box = new Box(1, 1, (text: string) => theme.bg(boxTheme, text));
	box.addChild(renderSubagentResult(result, options, theme));
	container.addChild(box);
}

function createSlashResultComponent(
	details: SlashMessageDetails,
	options: { expanded: boolean },
	theme: ExtensionContext["ui"]["theme"],
): Container {
	const container = new Container();
	let lastVersion = -1;
	container.render = (width: number): string[] => {
		const snapshot = getSlashRenderableSnapshot(details);
		if (snapshot.version !== lastVersion || isSlashResultRunning(snapshot.result)) {
			lastVersion = snapshot.version;
			rebuildSlashResultContainer(container, snapshot.result, options, theme);
		}
		return Container.prototype.render.call(container, width);
	};
	return container;
}

class SubagentControlNoticeComponent implements Component {
	private readonly details: SubagentControlMessageDetails;
	private readonly theme: ExtensionContext["ui"]["theme"];

	constructor(details: SubagentControlMessageDetails, theme: ExtensionContext["ui"]["theme"]) {
		this.details = details;
		this.theme = theme;
	}

	invalidate(): void {}

	render(width: number): string[] {
		const eventLabel = this.details.event.type.replaceAll("_", " ");
		if (width < 3) return [truncateToWidth(`Subagent ${eventLabel}`, width)];
		const bodyWidth = Math.max(1, width - 2);
		const borderChar = "─";
		const header = ` ⚠ Subagent ${eventLabel}: ${this.details.event.agent} `;
		const headerText = truncateToWidth(header, bodyWidth, "");
		const headerPadding = Math.max(0, bodyWidth - visibleWidth(headerText));
		const lines = [this.theme.fg("accent", `╭${headerText}${borderChar.repeat(headerPadding)}╮`)];

		for (const line of wrapTextWithAnsi(formatSubagentControlNotice(this.details), bodyWidth)) {
			const text = truncateToWidth(line, bodyWidth, "");
			const padding = Math.max(0, bodyWidth - visibleWidth(text));
			lines.push(this.theme.fg("accent", `│${text}${" ".repeat(padding)}│`));
		}
		lines.push(this.theme.fg("accent", `╰${borderChar.repeat(bodyWidth)}╯`));
		return lines;
	}
}

export default function registerSubagentExtension(pi: ExtensionAPI): void {
	if (process.env[SUBAGENT_CHILD_ENV] === "1") {
		return;
	}

	ensureAccessibleDir(RESULTS_DIR);
	ensureAccessibleDir(ASYNC_DIR);
	cleanupOldChainDirs();

	const config = normalizeAsyncLaunchConfig(loadConfig());
	const acpWorker = Boolean(readAcpWorkerConfig());
	if (acpWorker) config.scheduledRuns = { ...config.scheduledRuns, enabled: false };
	const descriptionOptions = { schedulingDisabled: acpWorker };
	const waitToolConfig = resolveWaitToolConfig(config.waitTool);
	const tempArtifactsDir = getArtifactsDir(null);
	cleanupAllArtifactDirs(DEFAULT_ARTIFACT_CONFIG.cleanupDays);

	const state: SubagentState = {
		baseCwd: "",
		currentSessionId: null,
		sessionGeneration: 0,
		foregroundSubagentInFlight: 0,
		subagentSpawns: { sessionId: null, count: 0 },
		asyncJobs: new Map(),
		fleetJobs: new Map(),
		foregroundRuns: new Map(),
		foregroundControls: new Map(),
		lastForegroundControlId: null,
		pendingForegroundControlNotices: new Map(),
		cleanupTimers: new Map(),
		lastUiContext: null,
		poller: null,
		completionSeen: new Map(),
		watcher: null,
		watcherRestartTimer: null,
		resultFileCoalescer: {
			schedule: () => false,
			clear: () => {},
		},
	};

	const supervisorChannel = createNativeSupervisorChannel(pi, state);
	const mainWatchdog = registerMainWatchdog(pi);
	const { startResultWatcher, primeExistingResults, stopResultWatcher } = createResultWatcher(
		pi,
		state,
		RESULTS_DIR,
		10 * 60 * 1000,
	);

	let generation = 0;
	let executorPromise: Promise<ReturnType<typeof createSubagentExecutor>> | undefined;
	const pendingLaunches = new Set<Promise<void>>();
	const pendingAsyncLaunches = new Set<Promise<void>>();
	let unregisterCancellation: (() => void) | undefined;
	const undeliveredRuns = new Set<string>();
	const cancelledDeliveries = new Set<string>();
	let cancellingOwnedWork = 0;

	const {
		ensurePoller,
		refreshWidget,
		handleStarted,
		handleComplete: trackComplete,
		resetJobs,
		restoreActiveJobs,
	} = createAsyncJobTracker(pi, state, ASYNC_DIR, {
		widgetEnabled: config.asyncWidget !== false,
	});
	const handleComplete = (data: unknown) => {
		trackComplete(data);
		const result = data as { id?: string; sessionId?: string };
		if (typeof state.currentSessionId === "string" && result.sessionId !== state.currentSessionId) return;
		if (typeof result.id === "string" && result.id.trim()) {
			supervisorChannel.settleRunQuestions(result.id, "async run settled");
		}
	};
	let executorExecute:
		| ((
				id: string,
				params: SubagentParamsLike,
				signal: AbortSignal | undefined,
				onUpdate: ((r: AgentToolResult<Details>) => void) | undefined,
				ctx: ExtensionContext,
		  ) => Promise<AgentToolResult<Details>>)
		| undefined;
	const scheduledRunManager = createScheduledRunManager({
		config,
		disabledReason: acpWorker ? ACP_SCHEDULING_DISABLED : undefined,
		launch: (params, ctx, signal) => {
			if (!executorExecute) {
				return Promise.resolve({
					content: [{ type: "text", text: "Scheduled subagent launch is unavailable (executor not ready)." }],
					isError: true,
					details: { mode: "management" as const, results: [] },
				});
			}
			return executorExecute(randomUUID(), params, signal, undefined, ctx);
		},
	});
	const executor: ReturnType<typeof createSubagentExecutor> = {
		async execute(id, params, signal, onUpdate, ctx) {
			let resolveLaunchReady!: () => void;
			let launchReady = false;
			const launchReadyPromise = new Promise<void>((resolve) => {
				resolveLaunchReady = resolve;
			});
			const markLaunchReady = () => {
				if (launchReady) return;
				launchReady = true;
				pendingLaunches.delete(launchReadyPromise);
				pendingAsyncLaunches.delete(launchReadyPromise);
				resolveLaunchReady();
			};
			pendingLaunches.add(launchReadyPromise);
			if (isAsyncSubagentExecution(resolveSubagentRequestParams(params)))
				pendingAsyncLaunches.add(launchReadyPromise);
			try {
				const currentGeneration = generation;
				signal?.throwIfAborted();
				if (!executorPromise) {
					const pending = import("../runs/foreground/subagent-executor.ts").then(({ createSubagentExecutor }) => {
						if (generation !== currentGeneration)
							throw new Error("Subagent session changed before initialization");
						return createSubagentExecutor({
							pi,
							state,
							config,
							waitToolEnabled: waitToolConfig.enabled,
							handleScheduledRunAction: (params, ctx) => scheduledRunManager.handleToolCall(params, ctx),
							watchdog: mainWatchdog,
							tempArtifactsDir,
							getSubagentSessionRoot,
							expandTilde,
						});
					});
					executorPromise = pending;
					void pending.catch(() => {
						if (executorPromise === pending) executorPromise = undefined;
					});
				}
				const ready = await awaitWithAbort(executorPromise, signal);
				signal?.throwIfAborted();
				if (generation !== currentGeneration) throw new Error("Subagent session changed before execution");
				const execution = ready.execute(id, params, signal, onUpdate, ctx);
				markLaunchReady();
				return await execution;
			} finally {
				markLaunchReady();
			}
		},
	};
	executorExecute = executor.execute;

	registerSupervisorRenderers(pi, state);

	pi.registerMessageRenderer<SlashMessageDetails>(SLASH_RESULT_TYPE, (message, options, theme) => {
		const details = resolveSlashMessageDetails(message.details);
		if (!details) return undefined;
		return createSlashResultComponent(details, options, theme);
	});

	pi.registerMessageRenderer<undefined>(SLASH_TEXT_RESULT_TYPE, (message, _options, _theme) => {
		const content =
			typeof message.content === "string"
				? message.content
				: message.content
						.filter((entry) => entry.type === "text")
						.map((entry) => entry.text)
						.join("\n");
		return new Text(content, 0, 0);
	});

	pi.registerMessageRenderer<SubagentNotifyDetails>("subagent-notify", (message, _options, theme) => {
		const content = typeof message.content === "string" ? message.content : "";
		const details = (message.details as SubagentNotifyDetails | undefined) ?? parseSubagentNotifyContent(content);
		if (!details) return new Text(content, 0, 0);
		return renderSubagentNotify(details, theme);
	});

	pi.registerMessageRenderer<SubagentSteeringMessageDetails>(
		SUBAGENT_STEERING_MESSAGE_TYPE,
		(message, _options, theme) => {
			const details = message.details as SubagentSteeringMessageDetails | undefined;
			if (!details) return undefined;
			return new Text(
				theme.fg(details.state === "recovered" ? "warning" : "error", formatSteeringNotice(details)),
				0,
				0,
			);
		},
	);

	pi.registerMessageRenderer<SubagentControlMessageDetails>(SUBAGENT_CONTROL_MESSAGE_TYPE, () => undefined);

	const executeSubagentCollapsed = async (
		id: string,
		params: SubagentParamsLike,
		signal: AbortSignal | undefined,
		onUpdate: ((result: AgentToolResult<Details>) => void) | undefined,
		ctx: ExtensionContext,
	) => {
		if (ctx.hasUI) ctx.ui.setToolsExpanded(false);
		const isCommunication =
			(params.action === "steer" || params.action === "resume") && typeof params.message === "string";
		const displayTitle = isCommunication ? resolveSubagentActionDisplayTitle(params, state) : undefined;
		const jobs = isCommunication ? matchingActionJobs(state, (params.id || params.runId || "").trim()) : [];
		const targetNames = new Map(
			jobs.length === 1 ? jobs[0]!.steps?.map((step, index) => [step.index ?? index, childRowLabel(step)]) : [],
		);
		const result = await executor.execute(id, params, signal, onUpdate, ctx);
		if (displayTitle && result.details) result.details.displayTitle = displayTitle;
		if (isCommunication && result.details && typeof params.message === "string") {
			const targets = result.details.steering?.targets.map(
				(target) => targetNames.get(target.index) ?? `Subagent ${target.index + 1}`,
			);
			const peer = targets?.length ? targets.join(", ") : displayTitle || "Subagent";
			result.details.communication = { direction: "to", peer, kind: "steer", message: params.message };
		}
		return result;
	};

	const slashBridge = registerSlashSubagentBridge({
		events: pi.events,
		getContext: () => state.lastUiContext,
		execute: (id, params, signal, onUpdate, ctx) => executeSubagentCollapsed(id, params, signal, onUpdate, ctx),
	});

	const promptTemplateBridge = registerPromptTemplateDelegationBridge({
		events: pi.events,
		getContext: () => state.lastUiContext,
		execute: (requestId, params, signal, ctx, onUpdate) =>
			executeSubagentCollapsed(requestId, params, signal, onUpdate, ctx),
	});

	const rpcBridge = registerSubagentRpcBridge({
		events: pi.events,
		getContext: () => state.lastUiContext,
		execute: (id, params, signal, onUpdate, ctx) => executor.execute(id, params, signal, onUpdate, ctx),
	});

	const tool: ToolDefinition<typeof SubagentParams | typeof AcpSubagentParams, Details> = {
		name: "subagent",
		label: "Subagent",
		description: buildSubagentToolDescription(config, descriptionOptions),
		parameters: acpWorker ? AcpSubagentParams : SubagentParams,
		// lunr: same-turn SINGLE calls overlap; sequential work uses chain.
		executionMode: "parallel",

		prepareArguments(args) {
			// Run friendly chain validation before pi-ai's raw TypeBox schema check
			// so the model sees which property is disallowed, what is allowed, and a
			// valid example instead of `chain.N: must not have additional properties`.
			validateChainInput(args);
			return args as never;
		},

		execute(id, params, signal, onUpdate, ctx) {
			// The tool call was validated against the schema, whose enums TypeBox types as plain strings.
			return executeSubagentCollapsed(id, params as SubagentParamsLike, signal, onUpdate, ctx);
		},

		renderCall: (args, theme, context) =>
			renderSubagentCall(args, theme, context, {
				resolveActionTitle: (params) => resolveSubagentActionDisplayTitle(params, state),
			}),

		renderResult(result, options, theme, context) {
			if (result.details?.communication)
				return renderCommunicationResult(result.content, result.details, options.expanded, context.isError, theme);
			if (subagentResultIsRunning(result)) {
				ensureSubagentResultAnimation(context);
			} else {
				clearLegacyResultAnimationTimer(context);
			}
			const state = context.state as {
				frame?: number;
				animEntries?: Array<{ text: Text; line: (frame: number) => string }>;
			};
			// lunr: collect running-glyph line templates while rendering so the
			// animation timer can rewrite them in place (see ensureSubagentResultAnimation).
			const entries: Array<{ text: Text; line: (frame: number) => string }> = [];
			state.animEntries = entries;
			subagentAnimSink.current = entries;
			try {
				return renderSubagentResult(result, options, theme, state.frame ?? 0);
			} finally {
				subagentAnimSink.current = null;
			}
		},
	};

	pi.registerTool(tool);

	// lunr: register a callback so model-tier settings changes rebuild the subagent
	// tool description and refresh the live registry.
	const modelTierBridge = (globalThis as Record<symbol, unknown>)[Symbol.for("@lunr/model-tiers")] as
		| { registerToolDescriptionRefresher?: (refresher: () => void) => void }
		| undefined;
	modelTierBridge?.registerToolDescriptionRefresher?.(() => {
		tool.description = buildSubagentToolDescription(config, descriptionOptions);
		// pi.runtime is not on ExtensionAPI; registerTool refreshes the live registry.
		pi.registerTool(tool);
	});

	registerWaitTool(pi, state, waitToolConfig.enabled, async (signal) => {
		const launches = [...pendingLaunches];
		if (launches.length === 0) return;
		await awaitWithAbort(
			Promise.all(launches).then(() => {}),
			signal,
		);
	});

	pi.on("agent_end", async (_event, ctx) => {
		if (ctx.hasUI) return;
		await drainOutstandingWork({ state, events: pi.events, hasPendingMessages: () => ctx.hasPendingMessages() });
	});

	registerSlashCommands(pi, state);

	const notifyOptions = {
		batchConfig: config.completionBatch,
		onDelivered: (runId: string) => {
			undeliveredRuns.delete(runId);
			cancelledDeliveries.delete(runId);
		},
		canTriggerTurn: (runId: string) => cancellingOwnedWork === 0 && !cancelledDeliveries.has(runId),
	};
	let disposeNotify = registerSubagentNotify(pi, state, notifyOptions);
	const visibleControlNotices = new Set<string>();
	const controlEventHandler = (payload: unknown) => {
		handleSubagentControlNotice({
			pi,
			state,
			visibleControlNotices,
			details: payload as SubagentControlMessageDetails,
		});
	};
	const steeringNoticeHandler = (payload: unknown) => {
		handleSubagentSteeringNotice({ pi, state, details: payload as SubagentSteeringMessageDetails });
	};
	const eventUnsubscribes = [
		pi.events.on(SUBAGENT_ASYNC_STARTED_EVENT, (data: unknown) => {
			handleStarted(data);
			if (!data || typeof data !== "object" || !("id" in data) || typeof data.id !== "string") return;
			const job = state.asyncJobs.get(data.id);
			if (job?.sessionId !== state.currentSessionId) return;
			undeliveredRuns.add(data.id);
			if (cancellingOwnedWork > 0) cancelledDeliveries.add(data.id);
			else cancelledDeliveries.delete(data.id);
		}),
		pi.events.on(SUBAGENT_ASYNC_COMPLETE_EVENT, handleComplete),
		pi.events.on(SUBAGENT_CONTROL_EVENT, controlEventHandler),
		pi.events.on(SUBAGENT_STEERING_NOTICE_EVENT, steeringNoticeHandler),
		rpcBridge.dispose,
	];

	pi.on("tool_result", (event, ctx) => {
		if (event.toolName !== "subagent") return;
		if (!ctx.hasUI) return;
		state.lastUiContext = ctx;
		if (state.asyncJobs.size > 0) {
			refreshWidget(ctx);
			ensurePoller();
		}
	});

	const cleanupSessionArtifacts = (ctx: ExtensionContext) => {
		try {
			const sessionFile = ctx.sessionManager.getSessionFile();
			if (sessionFile) {
				cleanupOldArtifacts(getArtifactsDir(sessionFile), DEFAULT_ARTIFACT_CONFIG.cleanupDays);
			}
		} catch {
			// Cleanup failures should not block session lifecycle events.
		}
	};

	const resetSessionState = (ctx: ExtensionContext) => {
		generation++;
		disposeNotify();
		disposeNotify = registerSubagentNotify(pi, state, notifyOptions);
		stopResultWatcher();
		supervisorChannel.dispose();
		state.sessionGeneration = (state.sessionGeneration ?? 0) + 1;
		executorPromise = undefined;
		pendingLaunches.clear();
		pendingAsyncLaunches.clear();
		undeliveredRuns.clear();
		cancelledDeliveries.clear();
		cancellingOwnedWork = 0;
		unregisterCancellation?.();
		state.baseCwd = ctx.cwd;
		state.currentSessionId = resolveCurrentSessionId(ctx.sessionManager);
		state.subagentSpawns = { sessionId: state.currentSessionId, count: 0 };
		// Child spawn paths pass the owning session explicitly. Shared process
		// environment cannot represent several simultaneous gateway parents.
		state.lastUiContext = ctx;
		cleanupSessionArtifacts(ctx);
		clearPendingForegroundControlNotices(state);
		visibleControlNotices.clear();
		for (const entry of ctx.sessionManager.getEntries()) {
			if (
				(entry.type !== "custom_message" && entry.type !== "custom") ||
				entry.customType !== SUBAGENT_CONTROL_MESSAGE_TYPE
			)
				continue;
			const data = entry.type === "custom_message" ? entry.details : entry.data;
			if (!data || typeof data !== "object" || !("event" in data)) continue;
			const details = data as SubagentControlMessageDetails;
			if (typeof details.event?.runId !== "string" || typeof details.event.type !== "string") continue;
			visibleControlNotices.add(controlNotificationKey(details.event, details.childIntercomTarget));
		}
		resetJobs(ctx);
		restoreActiveJobs(ctx);
		for (const job of state.asyncJobs.values()) {
			if (job.sessionId === state.currentSessionId && (job.status === "queued" || job.status === "running"))
				undeliveredRuns.add(job.asyncId);
		}
		const sessionId = state.currentSessionId;
		const sessionGeneration = generation;
		if (sessionId) {
			const cancellation = createSubagentCancellation({
				pendingLaunches: pendingAsyncLaunches,
				isCurrent: () => generation === sessionGeneration && state.currentSessionId === sessionId,
				getActiveRunIds: () =>
					[...state.asyncJobs.values()]
						.filter((job) => job.sessionId === sessionId && (job.status === "queued" || job.status === "running"))
						.map((job) => job.asyncId),
				async stopRun(id) {
					const result = await executor.execute(
						randomUUID(),
						{ action: "stop", id },
						new AbortController().signal,
						undefined,
						ctx,
					);
					return !result.isError;
				},
			});
			// Results use the session file identity; gateway controls use its UUID.
			const ownedCancellation = {
				...cancellation,
				hasPendingWork: () =>
					generation === sessionGeneration &&
					state.currentSessionId === sessionId &&
					(pendingAsyncLaunches.size > 0 || undeliveredRuns.size > 0 || disposeNotify.hasPendingCompletions()),
				async stop() {
					if (!readAcpWorkerConfig() || generation !== sessionGeneration) return cancellation.stop();
					cancellingOwnedWork++;
					for (const id of undeliveredRuns) cancelledDeliveries.add(id);
					disposeNotify.discardPending();
					try {
						const result = await cancellation.stop();
						if (!result.failed && generation === sessionGeneration) {
							undeliveredRuns.clear();
							disposeNotify.discardPending();
						}
						return result;
					} finally {
						if (generation === sessionGeneration) cancellingOwnedWork--;
					}
				},
			};
			const identities = new Set([sessionId, ctx.sessionManager.getSessionId()]);
			const unregisters = [...identities]
				.filter((id): id is string => Boolean(id))
				.map((id) => registerSubagentCancellation(id, ownedCancellation));
			unregisterCancellation = () => {
				for (const unregister of unregisters) unregister();
			};
		}
		scheduledRunManager.bindSession(ctx);
		restoreSlashFinalSnapshots(ctx.sessionManager.getEntries());
		startResultWatcher();
		primeExistingResults();
	};

	pi.on("session_start", (_event, ctx) => {
		resetSessionState(ctx);
		rpcBridge.emitReady(ctx);
		supervisorChannel.start();
	});

	pi.on("session_shutdown", () => {
		generation++;
		supervisorChannel.cancelOwnedQuestions("parent session shutdown");
		state.sessionGeneration = (state.sessionGeneration ?? 0) + 1;
		executorPromise = undefined;
		pendingLaunches.clear();
		pendingAsyncLaunches.clear();
		unregisterCancellation?.();
		disposeNotify();
		mainWatchdog.dispose();
		for (const unsubscribe of eventUnsubscribes) {
			try {
				unsubscribe();
			} catch {
				// Best effort cleanup during shutdown.
			}
		}
		stopResultWatcher();
		scheduledRunManager.stop();
		if (state.poller) clearInterval(state.poller);
		state.poller = null;
		clearPendingForegroundControlNotices(state);
		for (const timer of state.cleanupTimers.values()) {
			clearTimeout(timer);
		}
		state.cleanupTimers.clear();
		state.asyncJobs.clear();
		clearSlashSnapshots();
		slashBridge.cancelAll();
		slashBridge.dispose();
		promptTemplateBridge.cancelAll();
		promptTemplateBridge.dispose();
		supervisorChannel.dispose();
		if (state.lastUiContext) disposeSubagentWidget(state.lastUiContext);
		try {
			if (state.lastUiContext?.hasUI) {
				state.lastUiContext.ui.setWidget(WIDGET_KEY, undefined);
			}
		} catch (error) {
			if (!isStaleExtensionContextError(error)) throw error;
		}
	});
}
