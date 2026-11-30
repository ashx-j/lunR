import type { AgentToolResult } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { StringEnum } from "@earendil-works/pi-ai/compat";
import type { ExtractedContent } from "./extract.ts";
import type { QueryResultData } from "./storage.ts";
import type { SummaryGenerationContext, SummaryMeta } from "./summary-review.ts";
import { buildSearchErrorPlan, type SearchErrorDetails } from "./render-search-error.ts";
import {
	collectSearchQueries,
	formatSearchCallTitle,
	formatSearchChrome,
	formatSearchDetail,
} from "./render-search-chrome.ts";
import {
	GroupedCallText,
	toolGroupTree,
	toolStatusDotFromContext,
} from "../../modes/interactive/tool-renderers/render-utils.ts";
import { openCuratorBrowser } from "./curator-browser.ts";
import {
	type CuratorWorkflow,
	loadConfig,
	loadConfigForExtensionInit,
	loadCuratorBootstrap,
	normalizeProviderInput,
	normalizeQueryList,
	type PendingCurate,
	resolveWorkflow,
} from "./web-config.ts";
import { extractDomain, renderSearchErrorPlan, type WebSearchDetails } from "./web-format.ts";
import {
	assertActiveRequest,
	buildCurationCancelledReturn,
	buildSearchReturn,
	closeCurator,
	ensureSummaryReview,
	loadSummaryModelChoices,
	registerWebTool,
	runSearch,
	type WebAccessState,
} from "./web-state.ts";

/** Registers web_search: plain search, auto-summary, or search streamed into the browser curator. */
export function registerWebSearchTool(state: WebAccessState) {
	const { pendingCurates, activeCurators, curateKey } = state;
	registerWebTool(state, {
		name: "web_search",
		label: "Web Search",
		description: `Search the web using OpenAI, Brave, Parallel, Tavily, Exa, Perplexity, or Gemini. Use web_search for discovery and fetch_content for reading URLs. When the browser tool is available, use it for JavaScript-rendered inspection or explicit website interaction; never automatically fall back to browser. Returns an AI-synthesized answer with source citations. OpenAI web_search uses a Codex subscription or OpenAI API key. For comprehensive research, prefer queries (plural) with 2-4 varied angles over a single query — each query gets its own synthesized answer, so varying phrasing and scope gives much broader coverage. When includeContent is true, full page content is fetched in the background. Searches auto-open the interactive browser curator and stream results live; set workflow to "none" to skip curation or "auto-summary" for a model-generated summary without the browser curator. Provider auto-selects: OpenAI when suitable and available, then Exa, Brave, Parallel, Tavily, Perplexity, Gemini API, then Gemini Web.`,
		promptSnippet:
			"Use for web research questions. Prefer {queries:[...]} with 2-4 varied angles over a single query for broader coverage.",
		parameters: Type.Object({
			query: Type.Optional(
				Type.String({
					description:
						"Single search query. For research tasks, prefer 'queries' with multiple varied angles instead.",
				}),
			),
			queries: Type.Optional(
				Type.Array(Type.String(), {
					description:
						"Multiple queries searched in sequence, each returning its own synthesized answer. Prefer this for research — vary phrasing, scope, and angle across 2-4 queries to maximize coverage. Good: ['React vs Vue performance benchmarks 2026', 'React vs Vue developer experience comparison', 'React ecosystem size vs Vue ecosystem']. Bad: ['React vs Vue', 'React vs Vue comparison', 'React vs Vue review'] (too similar, redundant results).",
				}),
			),
			numResults: Type.Optional(Type.Number({ description: "Results per query (default: 5, max: 20)" })),
			includeContent: Type.Optional(Type.Boolean({ description: "Fetch full page content (async)" })),
			recencyFilter: Type.Optional(
				StringEnum(["day", "week", "month", "year"] as const, { description: "Filter by recency" }),
			),
			domainFilter: Type.Optional(
				Type.Array(Type.String(), { description: "Limit to domains (prefix with - to exclude)" }),
			),
			provider: Type.Optional(
				StringEnum(["auto", "openai", "brave", "parallel", "tavily", "exa", "perplexity", "gemini"] as const, {
					description: "Search provider (default: auto)",
				}),
			),
			workflow: Type.Optional(
				StringEnum(["none", "summary-review", "auto-summary"] as const, {
					description:
						"Search workflow mode: none = no curator, summary-review = open curator with auto summary draft (default), auto-summary = generate summary without opening curator",
				}),
			),
		}),

		async execute(callId, params, incomingSignal, onUpdate, ctx) {
			const generation = state.sessionGeneration;
			const signal = incomingSignal
				? AbortSignal.any([incomingSignal, state.sessionAbort.signal])
				: state.sessionAbort.signal;
			assertActiveRequest(state, generation, signal);
			const rawQueryList: unknown[] = Array.isArray(params.queries)
				? params.queries
				: params.query !== undefined
					? [params.query]
					: [];
			const queryList = normalizeQueryList(rawQueryList);
			const configWorkflow = loadConfigForExtensionInit().workflow;
			const workflow = resolveWorkflow(params.workflow ?? configWorkflow, ctx?.hasUI !== false);
			const shouldCurate = workflow === "summary-review";

			if (queryList.length === 0) {
				return {
					content: [{ type: "text", text: "Error: No query provided. Use 'query' or 'queries' parameter." }],
					details: { error: "No query provided" },
				};
			}

			if (shouldCurate && !ctx) {
				return {
					content: [{ type: "text", text: "Error: Curation requires an active extension context." }],
					details: { error: "Missing extension context" },
				};
			}

			if (shouldCurate) {
				closeCurator(state, callId);

				let resolvePromise: (value: AgentToolResult<unknown>) => void = () => {};
				const promise = new Promise<AgentToolResult<unknown>>((resolve) => {
					resolvePromise = resolve;
				});
				const includeContent = params.includeContent ?? false;
				const searchResults = new Map<number, QueryResultData>();
				const allInlineContent: ExtractedContent[] = [];
				const searchAbort = new AbortController();
				const searchSignal = signal ? AbortSignal.any([signal, searchAbort.signal]) : searchAbort.signal;
				let cancelled = false;

				const bootstrap = await loadCuratorBootstrap(params.provider, ctx, {
					numResults: params.numResults,
					recencyFilter: params.recencyFilter,
				});
				assertActiveRequest(state, generation, signal);
				const availableProviders = bootstrap.availableProviders;
				const defaultProvider = bootstrap.defaultProvider;
				const rawSearchProvider =
					normalizeProviderInput(params.provider ?? loadConfig().provider ?? "auto") ?? "auto";
				const searchProvider = rawSearchProvider === "auto" ? "auto" : defaultProvider;
				const curatorTimeoutSeconds = bootstrap.timeoutSeconds;
				const curatorWorkflow: CuratorWorkflow = "summary-review";

				const summaryContext: SummaryGenerationContext = {
					model: ctx.model,
					modelRegistry: ctx.modelRegistry,
					cwd: ctx.cwd,
					isProjectTrusted: () => ctx.isProjectTrusted(),
				};
				const summaryModelChoices = await loadSummaryModelChoices(summaryContext);
				assertActiveRequest(state, generation, signal);

				const pc: PendingCurate = {
					phase: "searching",
					workflow: curatorWorkflow,
					summaryContext,
					searchResults,
					allInlineContent,
					queryList,
					includeContent,
					numResults: params.numResults,
					recencyFilter: params.recencyFilter,
					domainFilter: params.domainFilter,
					availableProviders,
					defaultProvider,
					searchProvider,
					summaryModels: summaryModelChoices.summaryModels,
					defaultSummaryModel: summaryModelChoices.defaultSummaryModel,
					timeoutSeconds: curatorTimeoutSeconds,
					onUpdate: onUpdate as PendingCurate["onUpdate"],
					signal,
					abortSearches: () => {
						if (!searchAbort.signal.aborted) searchAbort.abort();
					},
					finish: () => {},
					cancel: () => {},
				};

				const finish = (value: AgentToolResult<unknown>) => {
					if (cancelled) return;
					cancelled = true;
					pc.abortSearches();
					signal?.removeEventListener("abort", onAbort);
					pendingCurates.delete(callId);
					resolvePromise(value);
				};

				const cancel = (reason: "user" | "stale" = "stale") => {
					if (cancelled) return;
					const conn = activeCurators.get(callId)?.getConnectionState();
					finish(
						buildCurationCancelledReturn(reason, {
							queries: Array.from(searchResults.values()),
							queryCount: queryList.length,
							browserConnected: conn?.browserConnected,
							lastHeartbeatAgeMs: conn?.lastHeartbeatAgeMs,
							curatorUrl: pc.curatorUrl,
							browserOpenError: pc.browserOpenError,
						}),
					);
				};

				pc.finish = finish;
				pc.cancel = cancel;

				const onAbort = () => closeCurator(state, callId);
				pendingCurates.set(callId, pc);
				signal?.addEventListener("abort", onAbort, { once: true });
				pc.browserPromise = openCuratorBrowser(state, callId, pc, false, ctx);

				for (let qi = 0; qi < queryList.length; qi++) {
					if (signal?.aborted || cancelled || searchAbort.signal.aborted) break;
					onUpdate?.({
						content: [{ type: "text", text: `Searching ${qi + 1}/${queryList.length}: "${queryList[qi]}"...` }],
						details: { phase: "searching", progress: qi / queryList.length, currentQuery: queryList[qi] },
					});
					const requestedProvider = pc.searchProvider;
					try {
						const { answer, results, inlineContent, provider } = await runSearch(state, queryList[qi], {
							provider: requestedProvider,
							numResults: params.numResults,
							recencyFilter: params.recencyFilter,
							domainFilter: params.domainFilter,
							includeContent: params.includeContent,
							signal: searchSignal,
							extensionContext: ctx,
						});
						if (signal?.aborted || cancelled || searchAbort.signal.aborted) break;
						searchResults.set(qi, { query: queryList[qi], answer, results, error: null, provider });
						if (inlineContent) allInlineContent.push(...inlineContent);
						const curator = activeCurators.get(callId);
						if (curator) {
							curator.pushResult(qi, {
								answer,
								results: results.map((r) => ({ title: r.title, url: r.url, domain: extractDomain(r.url) })),
								provider,
							});
						}
					} catch (err) {
						if (signal?.aborted || cancelled || searchAbort.signal.aborted) break;
						const message = err instanceof Error ? err.message : String(err);
						searchResults.set(qi, {
							query: queryList[qi],
							answer: "",
							results: [],
							error: message,
							provider: requestedProvider,
						});
						const curator = activeCurators.get(callId);
						if (curator) {
							curator.pushError(qi, message, requestedProvider);
						}
					}
				}

				if (signal?.aborted || cancelled || searchAbort.signal.aborted) {
					cancel();
					return promise;
				}

				await pc.browserPromise;
				const curator = activeCurators.get(callId);
				if (curator && !cancelled) {
					curator.searchesDone();
					if (pc.browserOpenError) {
						pc.onUpdate?.({
							content: [
								{ type: "text", text: `All searches complete. Open the curator manually: ${pc.curatorUrl}` },
							],
							details: {
								phase: "curator-fallback",
								progress: 1,
								curatorUrl: pc.curatorUrl,
								timeoutSeconds: pc.timeoutSeconds,
								shortcut: curateKey,
								browserOpenError: pc.browserOpenError,
							},
						});
					} else {
						pc.onUpdate?.({
							content: [
								{ type: "text", text: "All searches complete — waiting for summary approval in browser..." },
							],
							details: {
								phase: "curating",
								progress: 1,
								curatorUrl: pc.curatorUrl,
								timeoutSeconds: pc.timeoutSeconds,
								shortcut: curateKey,
							},
						});
					}
				}

				return promise;
			}

			const searchResults: QueryResultData[] = [];
			const allUrls: string[] = [];
			const allInlineContent: ExtractedContent[] = [];
			const resolvedProvider = normalizeProviderInput(params.provider ?? loadConfig().provider);

			for (let i = 0; i < queryList.length; i++) {
				assertActiveRequest(state, generation, signal);
				const query = queryList[i];

				onUpdate?.({
					content: [{ type: "text", text: `Searching ${i + 1}/${queryList.length}: "${query}"...` }],
					details: { phase: "search", progress: i / queryList.length, currentQuery: query },
				});

				try {
					const { answer, results, inlineContent, provider } = await runSearch(state, query, {
						provider: resolvedProvider,
						numResults: params.numResults,
						recencyFilter: params.recencyFilter,
						domainFilter: params.domainFilter,
						includeContent: params.includeContent,
						signal,
						extensionContext: ctx,
					});

					assertActiveRequest(state, generation, signal);
					searchResults.push({ query, answer, results, error: null, provider });
					for (const r of results) {
						if (!allUrls.includes(r.url)) {
							allUrls.push(r.url);
						}
					}
					if (inlineContent) allInlineContent.push(...inlineContent);
				} catch (err) {
					assertActiveRequest(state, generation, signal);
					const message = err instanceof Error ? err.message : String(err);
					const requestedProvider =
						typeof resolvedProvider === "string" && resolvedProvider !== "auto" ? resolvedProvider : undefined;
					searchResults.push({ query, answer: "", results: [], error: message, provider: requestedProvider });
				}
			}

			let approvedSummary: string | undefined;
			let summaryMeta: SummaryMeta | undefined;
			if (workflow === "auto-summary") {
				if (!ctx) {
					return {
						content: [{ type: "text", text: "Error: Auto-summary requires an active extension context." }],
						details: { error: "Missing extension context" },
					};
				}
				onUpdate?.({
					content: [{ type: "text", text: "Generating summary..." }],
					details: { phase: "generating-summary", progress: 1 },
				});
				const summaryContext: SummaryGenerationContext = {
					model: ctx.model,
					modelRegistry: ctx.modelRegistry,
					cwd: ctx.cwd,
					isProjectTrusted: () => ctx.isProjectTrusted(),
				};
				const summaryModelChoices = await loadSummaryModelChoices(summaryContext);
				const summaryReview = await ensureSummaryReview(state);
				const generated = await summaryReview.generateSummaryDraft(
					searchResults,
					summaryContext,
					signal,
					summaryModelChoices.defaultSummaryModel ?? undefined,
				);
				approvedSummary = generated.summary;
				summaryMeta = generated.meta;
			}

			assertActiveRequest(state, generation, signal);
			return buildSearchReturn(state, {
				queryList,
				results: searchResults,
				urls: allUrls,
				includeContent: params.includeContent ?? false,
				inlineContent: allInlineContent.length > 0 ? allInlineContent : undefined,
				workflow: workflow === "auto-summary" ? "auto-summary" : undefined,
				approvedSummary,
				summaryMeta,
			});
		},

		renderCall(args, theme, context) {
			// lunr: collapsed header is one line (title · count). Query list lives in expanded renderResult.
			const queryList = collectSearchQueries(args as { query?: unknown; queries?: unknown });
			const compact = Boolean(context && !context.isPartial && !context.expanded && !context.isError);
			const call = formatSearchCallTitle(queryList);
			if (call.empty) {
				return new Text(theme.fg("toolTitle", theme.bold("search ")) + theme.fg("error", "(no query)"), 0, 0);
			}
			const detail = formatSearchDetail(
				queryList,
				compact ? (context?.result?.details as WebSearchDetails | undefined) : undefined,
			);
			const header = new GroupedCallText("", 0, 0);
			header.setCall({
				role: context?.groupRole ?? "singleton",
				compact,
				tree: context ? toolGroupTree(context) : false,
				dot: context ? toolStatusDotFromContext(context, theme) : theme.fg("success", "●"),
				title: theme.fg("toolTitle", theme.bold("search")),
				detail: theme.fg("accent", detail),
			});
			return header;
		},

		renderResult(result, { expanded, isPartial }, theme, context) {
			const details = result.details as WebSearchDetails;

			if (isPartial) {
				if (details?.phase === "curator-fallback") {
					const lines = [theme.fg("warning", "Open the search curator manually:")];
					if (details?.curatorUrl) lines.push(theme.fg("muted", `  ${details.curatorUrl}`));
					if (details?.browserOpenError)
						lines.push(theme.fg("dim", `  auto-open failed: ${details.browserOpenError}`));
					const timeout = typeof details?.timeoutSeconds === "number" ? details.timeoutSeconds : undefined;
					const shortcut = typeof details?.shortcut === "string" ? details.shortcut : curateKey;
					lines.push(
						theme.fg(
							"dim",
							timeout ? `  auto-submits after ${timeout}s idle; ${shortcut} reopens` : `  ${shortcut} reopens`,
						),
					);
					return new Text(lines.join("\n"), 0, 0);
				}
				if (
					details?.phase === "curating" ||
					details?.phase === "waiting-for-approval" ||
					details?.phase === "generating-summary"
				) {
					const phaseText =
						details?.phase === "generating-summary"
							? "generating summary draft..."
							: details?.phase === "waiting-for-approval"
								? "summary draft ready; approve in browser..."
								: "waiting for summary approval in browser...";
					const lines = [theme.fg("accent", phaseText)];
					if (details?.curatorUrl) {
						lines.push(theme.fg("muted", `  ${details.curatorUrl}`));
					}
					const timeout = typeof details?.timeoutSeconds === "number" ? details.timeoutSeconds : undefined;
					const shortcut = typeof details?.shortcut === "string" ? details.shortcut : curateKey;
					if (timeout) {
						lines.push(theme.fg("dim", `  auto-submits after ${timeout}s idle; ${shortcut} reopens`));
					} else {
						lines.push(theme.fg("dim", `  ${shortcut} reopens`));
					}
					return new Text(lines.join("\n"), 0, 0);
				}
				if (details?.phase === "searching") {
					const progress = details?.progress ?? 0;
					const bar = "\u2588".repeat(Math.floor(progress * 10)) + "\u2591".repeat(10 - Math.floor(progress * 10));
					const query = details?.currentQuery || "";
					const display = query.length > 40 ? query.slice(0, 37) + "..." : query;
					return new Text(theme.fg("accent", `[${bar}] ${display}`), 0, 0);
				}
				const progress = details?.progress ?? 0;
				const bar = "\u2588".repeat(Math.floor(progress * 10)) + "\u2591".repeat(10 - Math.floor(progress * 10));
				return new Text(theme.fg("accent", `[${bar}] ${details?.phase || "searching"}`), 0, 0);
			}

			if (details?.error) {
				// Expandable Ctrl+O diagnostics: which queries completed, per-query errors,
				// browser connection state, cancel reason. See render-search-error.ts.
				const plan = buildSearchErrorPlan(details as SearchErrorDetails);
				if (plan) return renderSearchErrorPlan(plan, expanded, theme);
				return new Text(theme.fg("error", `Error: ${details.error}`), 0, 0);
			}

			// lunr: collapsed = status/count only. Expanded = query list, no answers/sources/summary.
			const queryList = collectSearchQueries(context?.args);
			const fallbackQueries = (details?.curatedQueries ?? []).map((cq) => cq.query).filter(Boolean);
			const chrome = formatSearchChrome({
				queries: queryList.length > 0 ? queryList : fallbackQueries,
				details,
				expanded,
			});
			const statusColor = expanded ? "accent" : "success";
			return new Text(chrome.result.map((line) => theme.fg(statusColor, line)).join("\n"), 0, 0);
		},
	});
}
