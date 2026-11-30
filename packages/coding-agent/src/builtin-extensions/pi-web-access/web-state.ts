import { type Api, complete, type Model } from "@earendil-works/pi-ai/compat";
import type { ExtensionAPI, ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { type KeyId, Text } from "@earendil-works/pi-tui";
import type { TSchema } from "typebox";
import type { GlimpseWindow } from "./curator-browser.ts";
import type { CuratorServerHandle } from "./curator-server.ts";
import type { ExtractedContent } from "./extract.ts";
import { loadExtract, loadGeminiSearch, loadSummaryReview } from "./lazy.ts";
import {
	createWebSession,
	getWebSession,
	runSessionCleanups,
	runWithWebSession,
	type WebSession,
} from "./session-cleanup.ts";
import { type createResultStore, generateId, type QueryResultData, type StoredSearchData } from "./storage.ts";
import { loadEnabledModelPatterns, modelMatchesEnabledPatterns } from "./summary-model-scope.ts";
import type { SummaryGenerationContext, SummaryMeta } from "./summary-review.ts";
import { loadConfig, type PendingCurate, type SummaryWorkflow } from "./web-config.ts";
import {
	duplicateQuerySet,
	formatEntryLine,
	formatQueryHeader,
	formatSearchSummary,
	hasFullInlineCoverage,
	stripThumbnails,
} from "./web-format.ts";

/** What one extension factory shares between its tools, commands and session hooks. The default export in index.ts builds it. */
export interface WebAccessState extends ReturnType<typeof createResultStore> {
	pi: ExtensionAPI;
	/** Replaced on every session start; tool calls run inside the session current when they start. */
	webSession: WebSession;
	curateKey: KeyId;
	activityKey: KeyId;
	pendingFetches: Map<string, AbortController>;
	pendingCurates: Map<string, PendingCurate>;
	activeCurators: Map<string, CuratorServerHandle>;
	glimpseWins: Map<string, GlimpseWindow>;
	sessionActive: boolean;
	widgetVisible: boolean;
	widgetUnsubscribe: (() => void) | null;
	/** Bumped on session start, tree change and shutdown so stale requests can tell they are stale. */
	sessionGeneration: number;
	sessionAbort: AbortController;
	/** Populated on first summary/curator use so sync curator submit/cancel can build fallbacks. */
	warmSummaryReview: Awaited<ReturnType<typeof loadSummaryReview>> | null;
}

// Details stay unknown: each renderer reads them through its own shape, also from restored sessions.
export function registerWebTool<TParams extends TSchema, TState>(
	state: WebAccessState,
	tool: ToolDefinition<TParams, unknown, TState>,
): void {
	state.pi.registerTool({
		...tool,
		execute: (...args) => runWithWebSession(state.webSession, () => tool.execute(...args)),
	});
}

export function abortPendingFetches(state: WebAccessState): void {
	for (const controller of state.pendingFetches.values()) controller.abort();
	state.pendingFetches.clear();
}

export function closeCurator(state: WebAccessState, callId?: string): void {
	if (callId !== undefined) {
		const win = state.glimpseWins.get(callId);
		state.glimpseWins.delete(callId);
		try {
			win?.close();
		} catch {
			// Best-effort close: the window may already be closed.
		}
		state.pendingCurates.get(callId)?.cancel("stale");
		state.pendingCurates.delete(callId);
		const curator = state.activeCurators.get(callId);
		state.activeCurators.delete(callId);
		try {
			curator?.close();
		} catch {
			// Best-effort close: the curator may already be closed.
		}
		return;
	}

	for (const win of state.glimpseWins.values()) {
		try {
			win.close();
		} catch {
			// Best-effort close: the window may already be closed.
		}
	}
	state.glimpseWins.clear();
	for (const pending of state.pendingCurates.values()) {
		try {
			pending.cancel("stale");
		} catch {
			// Best-effort cancel during cleanup.
		}
	}
	state.pendingCurates.clear();
	for (const curator of state.activeCurators.values()) {
		try {
			curator.close();
		} catch {
			// Best-effort close: the curator may already be closed.
		}
	}
	state.activeCurators.clear();
}

export function updateWidget(state: WebAccessState, ctx: ExtensionContext): void {
	const theme = ctx.ui.theme;
	const entries = state.webSession.activity.getEntries();
	const lines: string[] = [];
	lines.push(theme.fg("accent", "─── Web Search Activity " + "─".repeat(36)));

	if (entries.length === 0) {
		lines.push(theme.fg("muted", "  No activity yet"));
	} else {
		for (const entry of entries) lines.push("  " + formatEntryLine(entry, theme));
	}

	lines.push(theme.fg("accent", "─".repeat(60)));
	const rateInfo = state.webSession.activity.getRateLimitInfo();
	const resetMs = rateInfo.oldestTimestamp
		? Math.max(0, rateInfo.oldestTimestamp + rateInfo.windowMs - Date.now())
		: 0;
	const resetSec = Math.ceil(resetMs / 1000);
	lines.push(
		theme.fg("muted", `Rate: ${rateInfo.used}/${rateInfo.max}`) +
			(resetMs > 0 ? theme.fg("dim", ` (resets in ${resetSec}s)`) : ""),
	);
	// A factory keeps the unpadded, untruncated Text; a lines array would get both.
	ctx.ui.setWidget("web-activity", () => new Text(lines.join("\n"), 0, 0));
}

export async function handleSessionChange(state: WebAccessState, ctx: ExtensionContext): Promise<void> {
	abortPendingFetches(state);
	closeCurator(state);
	const cleanup = runSessionCleanups(state.webSession);
	state.webSession = createWebSession();
	state.sessionActive = true;
	state.restoreFromSession(ctx);
	state.widgetUnsubscribe?.();
	state.widgetUnsubscribe = null;
	state.webSession.activity.clear();
	if (state.widgetVisible) {
		state.widgetUnsubscribe = state.webSession.activity.onUpdate(() => updateWidget(state, ctx));
		updateWidget(state, ctx);
	}
	await cleanup;
}
export function assertActiveRequest(state: WebAccessState, generation: number, signal?: AbortSignal): void {
	signal?.throwIfAborted();
	if (generation !== state.sessionGeneration) throw new Error("Web request cancelled: session changed");
}

export async function startSession(state: WebAccessState, ctx: ExtensionContext): Promise<void> {
	state.sessionGeneration++;
	state.sessionAbort.abort();
	state.sessionAbort = new AbortController();
	await handleSessionChange(state, ctx);
}

export async function ensureSummaryReview(
	state: WebAccessState,
): Promise<Awaited<ReturnType<typeof loadSummaryReview>>> {
	if (!state.warmSummaryReview) state.warmSummaryReview = await loadSummaryReview();
	return state.warmSummaryReview;
}

export async function runSearch(
	state: WebAccessState,
	query: string,
	options: Parameters<Awaited<ReturnType<typeof loadGeminiSearch>>["search"]>[1],
) {
	const owner = getWebSession() ?? state.webSession;
	const { search } = await loadGeminiSearch();
	return runWithWebSession(owner, () => search(query, options));
}

export function startBackgroundFetch(state: WebAccessState, urls: string[]): string | null {
	if (urls.length === 0) return null;
	const fetchId = generateId();
	const controller = new AbortController();
	state.pendingFetches.set(fetchId, controller);
	void runWithWebSession(state.webSession, async () => {
		try {
			const { fetchAllContent } = await loadExtract();
			if (!state.sessionActive || !state.pendingFetches.has(fetchId)) return;
			const fetched = await fetchAllContent(urls, controller.signal);
			if (!state.sessionActive || !state.pendingFetches.has(fetchId)) return;
			const data: StoredSearchData = {
				id: fetchId,
				type: "fetch",
				timestamp: Date.now(),
				urls: stripThumbnails(fetched),
			};
			state.storeResult(fetchId, data);
			state.pi.appendEntry("web-search-results", data);
			const ok = fetched.filter((f) => !f.error).length;
			state.pi.sendMessage(
				{
					customType: "web-search-content-ready",
					content: `Content fetched for ${ok}/${fetched.length} URLs [${fetchId}]. Full page content now available.`,
					display: true,
				},
				{ triggerTurn: true },
			);
		} catch (err) {
			if (!state.sessionActive || !state.pendingFetches.has(fetchId)) return;
			const message = err instanceof Error ? err.message : String(err);
			const isAbort = (err instanceof Error && err.name === "AbortError") || message.toLowerCase().includes("abort");
			if (!isAbort) {
				state.pi.sendMessage(
					{
						customType: "web-search-error",
						content: `Content fetch failed [${fetchId}]: ${message}`,
						display: true,
					},
					{ triggerTurn: false },
				);
			}
		} finally {
			state.pendingFetches.delete(fetchId);
		}
	});
	return fetchId;
}

export function storeAndPublishSearch(state: WebAccessState, results: QueryResultData[]): string {
	const id = generateId();
	const data: StoredSearchData = {
		id,
		type: "search",
		timestamp: Date.now(),
		queries: results,
	};
	state.storeResult(id, data);
	state.pi.appendEntry("web-search-results", data);
	return id;
}

export interface SearchReturnOptions {
	queryList: string[];
	results: QueryResultData[];
	urls: string[];
	includeContent: boolean;
	inlineContent?: ExtractedContent[];
	curated?: boolean;
	curatedFrom?: number;
	workflow?: SummaryWorkflow;
	approvedSummary?: string;
	summaryMeta?: SummaryMeta;
}

export function normalizeSummaryMeta(meta: SummaryMeta | undefined, summaryText: string): SummaryMeta {
	const normalizedText = summaryText.trim();
	if (!meta) {
		return {
			model: null,
			durationMs: 0,
			tokenEstimate: normalizedText.length > 0 ? Math.max(1, Math.ceil(normalizedText.length / 4)) : 0,
			fallbackUsed: false,
			edited: false,
		};
	}

	return {
		model: meta.model,
		durationMs: Number.isFinite(meta.durationMs) && meta.durationMs >= 0 ? meta.durationMs : 0,
		tokenEstimate:
			Number.isFinite(meta.tokenEstimate) && meta.tokenEstimate >= 0
				? meta.tokenEstimate
				: normalizedText.length > 0
					? Math.max(1, Math.ceil(normalizedText.length / 4))
					: 0,
		fallbackUsed: meta.fallbackUsed === true,
		fallbackReason: meta.fallbackReason,
		edited: meta.edited === true,
	};
}

export function buildCurationCancelledReturn(
	reason: "user" | "stale",
	partial?: {
		queries?: QueryResultData[];
		queryCount?: number;
		browserConnected?: boolean;
		lastHeartbeatAgeMs?: number | null;
		curatorUrl?: string;
		browserOpenError?: string;
	},
) {
	const message = `Search curation cancelled (${reason}).`;
	const cancelledQueries = partial?.queries?.length
		? partial.queries.map((q) => ({
				query: q.query,
				provider: q.provider ?? null,
				error: q.error,
				resultCount: q.results?.length ?? 0,
			}))
		: undefined;
	const extraLines: string[] = [];
	if (partial?.curatorUrl) extraLines.push(`curator: ${partial.curatorUrl}`);
	if (partial?.browserOpenError) extraLines.push(`browser open error: ${partial.browserOpenError}`);
	return {
		content: [{ type: "text" as const, text: message }],
		details: {
			error: message,
			cancelled: true,
			cancelReason: reason,
			browserConnected: partial?.browserConnected,
			lastHeartbeatAgeMs: partial?.lastHeartbeatAgeMs,
			queryCount: partial?.queryCount,
			cancelledQueries,
			extraLines: extraLines.length > 0 ? extraLines : undefined,
		},
	};
}

export async function resolveFirstAvailableModel(
	ctx: SummaryGenerationContext,
	candidates: Array<{ provider: string; id: string }>,
): Promise<{ model: Model<Api>; apiKey: string; headers?: Record<string, string> }> {
	const enabledModelPatterns = loadEnabledModelPatterns(ctx);
	for (const { provider, id } of candidates) {
		const model = ctx.modelRegistry.find(provider, id);
		if (!model || !modelMatchesEnabledPatterns(model, enabledModelPatterns)) continue;
		const auth = await ctx.modelRegistry.getApiKeyAndHeaders(model);
		if (auth.ok && auth.apiKey) return { model, apiKey: auth.apiKey, headers: auth.headers };
	}
	throw new Error(`No enabled model available: ${candidates.map((c) => `${c.provider}/${c.id}`).join(", ")}`);
}

export async function rewriteSearchQuery(
	query: string,
	ctx: SummaryGenerationContext,
	signal: AbortSignal,
): Promise<string> {
	const { model, apiKey, headers } = await resolveFirstAvailableModel(ctx, [
		{ provider: "anthropic", id: "claude-haiku-4-5" },
		{ provider: "google", id: "gemini-2.5-flash" },
		{ provider: "openai", id: "gpt-4.1-mini" },
	]);
	const response = await complete(
		model,
		{
			messages: [
				{
					role: "user",
					content: [
						{
							type: "text",
							text: `Rewrite this web search query to get better, more specific results. Add relevant year qualifiers, precise technical terms, and specificity. Return ONLY the improved query text, nothing else.\n\nQuery: ${query}`,
						},
					],
					timestamp: Date.now(),
				},
			],
		},
		{ apiKey, headers, signal },
	);
	if (response.stopReason === "aborted") throw new Error("Aborted");
	const contentParts = Array.isArray(response.content) ? response.content : [];
	const text = contentParts
		.map((p) => {
			if (!p || typeof p !== "object") return "";
			const part: { type: string; text?: unknown } = p;
			return typeof part.text === "string" ? part.text : "";
		})
		.join("")
		.trim();
	if (!text) throw new Error("Rewrite returned empty response");
	return text;
}

export async function generateSummaryForSelectedIndices(
	state: WebAccessState,
	selectedQueryIndices: number[],
	resultsByIndex: Map<number, QueryResultData>,
	summaryContext: SummaryGenerationContext,
	signal?: AbortSignal,
	modelOverride?: string,
	feedback?: string,
): Promise<{ summary: string; meta: SummaryMeta }> {
	const selectedResults: QueryResultData[] = [];
	for (const qi of selectedQueryIndices) {
		const result = resultsByIndex.get(qi);
		if (result) selectedResults.push(result);
	}
	if (selectedResults.length === 0) {
		throw new Error("No selected results available for summary generation");
	}
	const summaryReview = await ensureSummaryReview(state);
	try {
		return await summaryReview.generateSummaryDraft(selectedResults, summaryContext, signal, modelOverride, feedback);
	} catch (err) {
		const isEmptyResponse = err instanceof Error && err.message.includes("Summary model returned empty response");
		if (!isEmptyResponse) throw err;
		const deterministic = summaryReview.buildDeterministicSummary(selectedResults);
		return {
			summary: deterministic.summary,
			meta: {
				...deterministic.meta,
				fallbackReason: "summary-model-empty-response",
			},
		};
	}
}

export async function loadSummaryModelChoices(
	summaryContext: SummaryGenerationContext,
): Promise<{ summaryModels: Array<{ value: string; label: string }>; defaultSummaryModel: string | null }> {
	const summaryModels: Array<{ value: string; label: string }> = [];
	const seen = new Set<string>();
	const availableValues = new Set<string>();

	const addModel = (provider: string, id: string) => {
		const value = `${provider}/${id}`;
		if (seen.has(value)) return;
		seen.add(value);
		summaryModels.push({ value, label: value });
	};

	let enabledModelPatterns: string[] | null = null;
	let scopeLoaded = true;
	try {
		enabledModelPatterns = loadEnabledModelPatterns(summaryContext);
		const availableModels = summaryContext.modelRegistry.getAvailable();
		for (const model of availableModels) {
			if (!modelMatchesEnabledPatterns(model, enabledModelPatterns)) continue;
			const value = `${model.provider}/${model.id}`;
			availableValues.add(value);
			addModel(model.provider, model.id);
		}
	} catch (err) {
		scopeLoaded = false;
		const message = err instanceof Error ? err.message : String(err);
		console.error(`Failed to load summary models: ${message}`);
	}

	const currentModelValue = summaryContext.model
		? `${summaryContext.model.provider}/${summaryContext.model.id}`
		: null;
	if (
		scopeLoaded &&
		summaryContext.model &&
		currentModelValue &&
		!seen.has(currentModelValue) &&
		modelMatchesEnabledPatterns(summaryContext.model, enabledModelPatterns)
	) {
		addModel(summaryContext.model.provider, summaryContext.model.id);
	}

	const config = loadConfig();
	const configuredSummaryModel = typeof config.summaryModel === "string" ? config.summaryModel.trim() : "";
	const preferredDefaults = ["anthropic/claude-haiku-4-5", "openai-codex/gpt-5.3-codex-spark"];

	let defaultSummaryModel: string | null = null;
	if (configuredSummaryModel.length > 0 && availableValues.has(configuredSummaryModel)) {
		defaultSummaryModel = configuredSummaryModel;
	}
	if (!defaultSummaryModel) {
		for (const preferred of preferredDefaults) {
			if (availableValues.has(preferred)) {
				defaultSummaryModel = preferred;
				break;
			}
		}
	}
	return { summaryModels, defaultSummaryModel };
}

export function resolveSummaryForSubmit(
	state: WebAccessState,
	payload: { selectedQueryIndices: number[]; summary?: string; summaryMeta?: SummaryMeta },
	resultsByIndex: Map<number, QueryResultData>,
): { approvedSummary: string; summaryMeta: SummaryMeta } {
	const submittedSummary = typeof payload.summary === "string" ? payload.summary.trim() : "";
	if (submittedSummary.length > 0) {
		return {
			approvedSummary: submittedSummary,
			summaryMeta: normalizeSummaryMeta(payload.summaryMeta, submittedSummary),
		};
	}

	const selected = filterByQueryIndices(payload.selectedQueryIndices, resultsByIndex).results;
	const fallbackResults = selected.length > 0 ? selected : [...resultsByIndex.values()];
	// Curator paths preload summary-review before opening; sync submit/cancel need it warm.
	if (!state.warmSummaryReview) {
		throw new Error("Summary review module is not loaded");
	}
	const deterministic = state.warmSummaryReview.buildDeterministicSummary(fallbackResults);
	return {
		approvedSummary: deterministic.summary,
		summaryMeta: deterministic.meta,
	};
}

export function buildSearchReturn(state: WebAccessState, opts: SearchReturnOptions) {
	const sc = opts.results.filter((r) => !r.error).length;
	const tr = opts.results.reduce((sum, r) => sum + r.results.length, 0);

	const hasApprovedSummary = typeof opts.approvedSummary === "string" && opts.approvedSummary.trim().length > 0;
	let output = "";
	if (hasApprovedSummary) {
		output = opts.approvedSummary!.trim();
	} else {
		if (opts.curated) {
			output +=
				"[These results were manually curated by the user in the browser. Use them as-is — do not re-search or discard.]\n\n";
		}
		const duplicateQueries = opts.curated ? duplicateQuerySet(opts.results) : new Set<string>();
		for (const { query, answer, results, error, provider } of opts.results) {
			if (opts.queryList.length > 1) {
				output += opts.curated ? formatQueryHeader(query, provider, duplicateQueries) : `## Query: "${query}"\n\n`;
			}
			if (error) output += `Error: ${error}\n\n`;
			else if (results.length === 0) output += "No results found.\n\n";
			else output += formatSearchSummary(results, answer) + "\n\n";
		}
	}

	const hasInlineReady = hasFullInlineCoverage(opts.urls, opts.inlineContent);
	let fetchId: string | null = null;
	if (hasInlineReady && opts.inlineContent) {
		fetchId = generateId();
		const data: StoredSearchData = {
			id: fetchId,
			type: "fetch",
			timestamp: Date.now(),
			urls: opts.inlineContent,
		};
		state.storeResult(fetchId, data);
		state.pi.appendEntry("web-search-results", data);
		if (!hasApprovedSummary) {
			output += `---\nFull content for ${opts.inlineContent.length} sources available [${fetchId}].`;
		}
	} else if (opts.includeContent) {
		fetchId = startBackgroundFetch(state, opts.urls);
		if (fetchId && !hasApprovedSummary) {
			output += `---\nContent fetching in background [${fetchId}]. Will notify when ready.`;
		}
	}

	const searchId = storeAndPublishSearch(state, opts.results);
	const isBackgroundFetch = fetchId !== null && !hasInlineReady;

	return {
		content: [{ type: "text" as const, text: output.trim() }],
		details: {
			queries: opts.queryList,
			queryCount: opts.queryList.length,
			successfulQueries: sc,
			totalResults: tr,
			includeContent: opts.includeContent,
			fetchId,
			fetchUrls: isBackgroundFetch ? opts.urls : undefined,
			searchId,
			...(opts.curated
				? {
						curated: true,
						curatedFrom: opts.curatedFrom,
						curatedQueries: opts.results.map((r) => ({
							query: r.query,
							provider: r.provider || null,
							answer: r.answer || null,
							sources: r.results.map((s) => ({ title: s.title, url: s.url })),
							error: r.error,
						})),
					}
				: {}),
			...(opts.workflow && hasApprovedSummary
				? {
						summary: {
							text: opts.approvedSummary!.trim(),
							workflow: opts.workflow,
							model: opts.summaryMeta?.model ?? null,
							durationMs: opts.summaryMeta?.durationMs ?? 0,
							tokenEstimate: opts.summaryMeta?.tokenEstimate ?? 0,
							fallbackUsed: opts.summaryMeta?.fallbackUsed === true,
							fallbackReason: opts.summaryMeta?.fallbackReason,
							edited: opts.summaryMeta?.edited === true,
						},
					}
				: {}),
		},
	};
}

export function filterByQueryIndices(selectedQueryIndices: number[], results: Map<number, QueryResultData>) {
	const filteredResults: QueryResultData[] = [];
	const filteredUrls: string[] = [];
	for (const qi of selectedQueryIndices) {
		const r = results.get(qi);
		if (r) {
			filteredResults.push(r);
			for (const res of r.results) {
				if (!filteredUrls.includes(res.url)) filteredUrls.push(res.url);
			}
		}
	}
	return { results: filteredResults, urls: filteredUrls };
}

export function collectAllResultsAndUrls(resultsByIndex: Map<number, QueryResultData>) {
	const results = [...resultsByIndex.values()];
	const urls: string[] = [];
	for (const result of results) {
		for (const source of result.results) {
			if (!urls.includes(source.url)) urls.push(source.url);
		}
	}
	return { results, urls };
}
