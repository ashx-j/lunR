import type { RegisteredCommand } from "@earendil-works/pi-coding-agent";
import type { SearchProvider } from "./gemini-search.ts";
import type { QueryResultData } from "./storage.ts";
import type { CuratorServerHandle } from "./curator-server.ts";
import type { SummaryGenerationContext } from "./summary-review.ts";
import { randomUUID } from "node:crypto";
import { platform } from "node:os";
import { loadCuratorServer } from "./lazy.ts";
import { getGlimpseOpen, openInBrowser, openInGlimpse } from "./curator-browser.ts";
import {
	type CuratorBootstrap,
	loadConfig,
	loadConfigForExtensionInit,
	loadCuratorBootstrap,
	normalizeProviderInput,
	normalizeQueryList,
	resolveWorkflow,
	saveConfig,
	type WebSearchWorkflow,
} from "./web-config.ts";
import { extractDomain } from "./web-format.ts";
import {
	buildSearchReturn,
	closeCurator,
	collectAllResultsAndUrls,
	ensureSummaryReview,
	filterByQueryIndices,
	generateSummaryForSelectedIndices,
	loadSummaryModelChoices,
	resolveSummaryForSubmit,
	rewriteSearchQuery,
	runSearch,
	type SearchReturnOptions,
	type WebAccessState,
} from "./web-state.ts";

/** Registers /websearch (hidden), /curator and /search. /websearch opens the curator and sends the approved results as a follow-up. */
export function registerSearchCommands(state: WebAccessState) {
	const { pi, activeCurators, glimpseWins, getAllResults, deleteResult } = state;
	// lunr: /search is the visible entry for the curator; /websearch stays a hidden alias for one release.
	const searchCuratorCommand: Omit<RegisteredCommand, "name" | "sourceInfo"> = {
		description: "Open web search curator (alias of /search)",
		hidden: true,
		handler: async (args, ctx) => {
			const generation = state.sessionGeneration;
			const sessionSignal = state.sessionAbort.signal;
			const sessionToken = randomUUID();
			const commandCallId = `cmd:${sessionToken}`;
			closeCurator(state, commandCallId);

			const raw = args.trim();
			const queries = raw.length > 0 ? normalizeQueryList(raw.split(",")) : [];

			let bootstrap: CuratorBootstrap;
			try {
				bootstrap = await loadCuratorBootstrap(undefined, ctx);
			} catch (err) {
				if (generation !== state.sessionGeneration) return;
				const message = err instanceof Error ? err.message : String(err);
				ctx.ui.notify(`Failed to load web search config: ${message}`, "error");
				return;
			}
			if (generation !== state.sessionGeneration) return;
			const availableProviders = bootstrap.availableProviders;
			const initialProvider = bootstrap.defaultProvider;
			const curatorTimeoutSeconds = bootstrap.timeoutSeconds;
			let currentProvider = initialProvider;
			const rawSearchProvider = normalizeProviderInput(loadConfig().provider ?? "auto") ?? "auto";
			let currentSearchProvider: SearchProvider = rawSearchProvider === "auto" ? "auto" : initialProvider;
			const summaryContext: SummaryGenerationContext = {
				model: ctx.model,
				modelRegistry: ctx.modelRegistry,
				cwd: ctx.cwd,
				isProjectTrusted: () => ctx.isProjectTrusted(),
			};
			const summaryModelChoices = await loadSummaryModelChoices(summaryContext);
			if (generation !== state.sessionGeneration) return;

			ctx.ui.notify("Opening web search curator...", "info");

			const collected = new Map<number, QueryResultData>();
			const searchAbort = new AbortController();
			const searchSignal = AbortSignal.any([searchAbort.signal, sessionSignal]);
			let aborted = false;
			let commandHandle: CuratorServerHandle | null = null;
			const isCommandActive = () =>
				generation === state.sessionGeneration &&
				(commandHandle === null || activeCurators.get(commandCallId) === commandHandle);

			function sendFollowUpFromReturn(payload: ReturnType<typeof buildSearchReturn>) {
				pi.sendMessage(
					{
						customType: "web-search-results",
						content: payload.content,
						display: true,
						details: payload.details,
					},
					{ triggerTurn: true, deliverAs: "followUp" },
				);
			}

			try {
				const [{ startCuratorServer }] = await Promise.all([loadCuratorServer(), ensureSummaryReview(state)]);
				if (!isCommandActive()) return;
				const handle = await startCuratorServer(
					{
						queries,
						sessionToken,
						timeout: curatorTimeoutSeconds,
						availableProviders,
						defaultProvider: initialProvider,
						searchProvider: currentSearchProvider,
						summaryModels: summaryModelChoices.summaryModels,
						defaultSummaryModel: summaryModelChoices.defaultSummaryModel,
					},
					{
						async onSummarize(selectedQueryIndices, summarizeSignal, model, feedback) {
							if (!isCommandActive()) {
								throw new Error("Curator session is no longer active.");
							}
							return generateSummaryForSelectedIndices(
								state,
								selectedQueryIndices,
								collected,
								summaryContext,
								summarizeSignal,
								model,
								feedback,
							);
						},
						onSubmit(payload) {
							if (!isCommandActive()) return;
							aborted = true;
							searchAbort.abort();
							const filtered =
								payload.selectedQueryIndices.length > 0
									? filterByQueryIndices(payload.selectedQueryIndices, collected)
									: collectAllResultsAndUrls(collected);
							const base: SearchReturnOptions = {
								queryList: filtered.results.map((r) => r.query),
								results: filtered.results,
								urls: filtered.urls,
								includeContent: false,
								curated: true,
								curatedFrom: collected.size,
							};
							if (!payload.rawResults) {
								const resolvedSummary = resolveSummaryForSubmit(state, payload, collected);
								base.workflow = "summary-review";
								base.approvedSummary = resolvedSummary.approvedSummary;
								base.summaryMeta = resolvedSummary.summaryMeta;
							}
							sendFollowUpFromReturn(buildSearchReturn(state, base));
							closeCurator(state, commandCallId);
						},
						onCancel(reason) {
							if (!isCommandActive()) return;
							aborted = true;
							searchAbort.abort();
							if (reason === "timeout") {
								const all = collectAllResultsAndUrls(collected);
								const resolvedSummary = resolveSummaryForSubmit(
									state,
									{ selectedQueryIndices: [], summary: undefined, summaryMeta: undefined },
									collected,
								);
								sendFollowUpFromReturn(
									buildSearchReturn(state, {
										queryList: all.results.map((r) => r.query),
										results: all.results,
										urls: all.urls,
										includeContent: false,
										curated: true,
										curatedFrom: collected.size,
										workflow: "summary-review",
										approvedSummary: resolvedSummary.approvedSummary,
										summaryMeta: resolvedSummary.summaryMeta,
									}),
								);
							}
							closeCurator(state, commandCallId);
						},
						onProviderChange(provider) {
							if (!isCommandActive()) return;
							const normalized = normalizeProviderInput(provider);
							if (!normalized || normalized === "auto") return;
							currentProvider = normalized;
							currentSearchProvider = normalized;
							try {
								saveConfig({ provider: normalized });
							} catch (err) {
								const message = err instanceof Error ? err.message : String(err);
								console.error(`Failed to persist default provider: ${message}`);
							}
						},
						async onAddSearch(query, queryIndex, provider) {
							if (!isCommandActive()) {
								throw new Error("Curator session is no longer active.");
							}
							const normalizedProvider = normalizeProviderInput(provider);
							const requestedProvider =
								!normalizedProvider || normalizedProvider === "auto"
									? currentSearchProvider
									: normalizedProvider;
							try {
								const {
									answer,
									results,
									provider: actualProvider,
								} = await runSearch(state, query, {
									provider: requestedProvider,
									signal: searchSignal,
									extensionContext: ctx,
								});
								if (!isCommandActive()) {
									throw new Error("Curator session is no longer active.");
								}
								collected.set(queryIndex, { query, answer, results, error: null, provider: actualProvider });
								return {
									answer,
									results: results.map((r) => ({ title: r.title, url: r.url, domain: extractDomain(r.url) })),
									provider: actualProvider,
								};
							} catch (err) {
								const message = err instanceof Error ? err.message : String(err);
								if (isCommandActive()) {
									collected.set(queryIndex, {
										query,
										answer: "",
										results: [],
										error: message,
										provider: requestedProvider,
									});
								}
								throw err;
							}
						},
						async onRewriteQuery(query, rewriteSignal) {
							if (!isCommandActive()) {
								throw new Error("Curator session is no longer active.");
							}
							return rewriteSearchQuery(query, summaryContext, rewriteSignal);
						},
					},
				);

				if (!isCommandActive()) {
					handle.close();
					return;
				}
				commandHandle = handle;
				activeCurators.set(commandCallId, handle);
				const open = platform() === "darwin" ? await getGlimpseOpen() : null;
				if (!isCommandActive()) return;
				let browserOpenError: string | null = null;
				if (open) {
					try {
						const win = openInGlimpse(open, handle.url, "Search Curator");
						glimpseWins.set(commandCallId, win);
						win.on("closed", () => {
							if (glimpseWins.get(commandCallId) === win) {
								glimpseWins.delete(commandCallId);
								closeCurator(state, commandCallId);
							}
						});
					} catch (err) {
						const message = err instanceof Error ? err.message : String(err);
						console.error(`Failed to open Glimpse curator window: ${message}`);
						glimpseWins.delete(commandCallId);
						try {
							await openInBrowser(pi, handle.url);
						} catch (browserErr) {
							browserOpenError = browserErr instanceof Error ? browserErr.message : String(browserErr);
						}
					}
				} else {
					try {
						await openInBrowser(pi, handle.url);
					} catch (browserErr) {
						browserOpenError = browserErr instanceof Error ? browserErr.message : String(browserErr);
					}
				}
				if (!isCommandActive()) return;
				if (browserOpenError) {
					console.error(`Failed to open curator UI: ${browserOpenError}`);
					ctx.ui.notify(
						`Search curator is running, but the browser did not open automatically. Open manually: ${handle.url}`,
						"info",
					);
				}

				if (queries.length > 0) {
					(async () => {
						for (let qi = 0; qi < queries.length; qi++) {
							if (aborted || !isCommandActive()) break;
							const requestedProvider = currentSearchProvider;
							try {
								const { answer, results, provider } = await runSearch(state, queries[qi], {
									provider: requestedProvider,
									signal: searchSignal,
									extensionContext: ctx,
								});
								if (aborted || !isCommandActive()) break;
								handle.pushResult(qi, {
									answer,
									results: results.map((r) => ({ title: r.title, url: r.url, domain: extractDomain(r.url) })),
									provider,
								});
								collected.set(qi, { query: queries[qi], answer, results, error: null, provider });
							} catch (err) {
								if (aborted || !isCommandActive()) break;
								const message = err instanceof Error ? err.message : String(err);
								handle.pushError(qi, message, requestedProvider);
								collected.set(qi, {
									query: queries[qi],
									answer: "",
									results: [],
									error: message,
									provider: requestedProvider,
								});
							}
						}
						if (!aborted && isCommandActive()) handle.searchesDone();
					})();
				} else {
					if (isCommandActive()) handle.searchesDone();
				}
			} catch (err) {
				closeCurator(state, commandCallId);
				if (generation !== state.sessionGeneration) return;
				const message = err instanceof Error ? err.message : String(err);
				ctx.ui.notify(`Failed to open curator: ${message}`, "error");
			}
		},
	};
	pi.registerCommand("websearch", searchCuratorCommand);

	pi.registerCommand("curator", {
		description: "Toggle or configure the search curator workflow",
		handler: async (args, ctx) => {
			const arg = args.trim().toLowerCase();

			let newWorkflow: WebSearchWorkflow;
			if (arg.length === 0) {
				const current = resolveWorkflow(loadConfigForExtensionInit().workflow, true);
				newWorkflow = current === "none" ? "summary-review" : "none";
			} else if (arg === "on") {
				newWorkflow = "summary-review";
			} else if (arg === "off") {
				newWorkflow = "none";
			} else if (arg === "none" || arg === "summary-review" || arg === "auto-summary") {
				newWorkflow = arg;
			} else {
				ctx.ui.notify(`Unknown option: ${arg}. Use on, off, summary-review, or auto-summary.`, "error");
				return;
			}

			try {
				saveConfig({ workflow: newWorkflow });
			} catch (err) {
				const message = err instanceof Error ? err.message : String(err);
				ctx.ui.notify(`Failed to save config: ${message}`, "error");
				return;
			}

			const label =
				newWorkflow === "none"
					? "Curator disabled — web_search will return raw results"
					: newWorkflow === "auto-summary"
						? "Auto-summary enabled — web_search will generate a summary without opening the curator"
						: "Curator enabled — web_search will open curator and auto-generate a summary draft";
			pi.sendMessage(
				{
					customType: "curator-config",
					content: [{ type: "text", text: label }],
					display: true,
					details: { workflow: newWorkflow },
				},
				{ triggerTurn: false, deliverAs: "followUp" },
			);
		},
	});

	// lunr: `/search <queries>` opens the curator with those queries. Bare `/search` opens an empty
	// curator, or lists stored results with a "New web search" row first when there are any.
	const NEW_SEARCH_OPTION = "New web search";
	pi.registerCommand("search", {
		description: "Search the web (comma-separate queries); with no query, browse stored results",
		handler: async (args, ctx) => {
			const results = getAllResults();
			if (args.trim() || results.length === 0) {
				await searchCuratorCommand.handler(args, ctx);
				return;
			}

			const options = results.map((r) => {
				const age = Math.floor((Date.now() - r.timestamp) / 60000);
				const ageStr = age < 60 ? `${age}m ago` : `${Math.floor(age / 60)}h ago`;
				if (r.type === "search" && r.queries) {
					const query = r.queries[0]?.query || "unknown";
					return `[${r.id.slice(0, 6)}] "${query}" (${r.queries.length} queries) - ${ageStr}`;
				}
				if (r.type === "fetch" && r.urls) {
					return `[${r.id.slice(0, 6)}] ${r.urls.length} URLs fetched - ${ageStr}`;
				}
				return `[${r.id.slice(0, 6)}] ${r.type} - ${ageStr}`;
			});

			const choice = await ctx.ui.select("Stored Search Results", [NEW_SEARCH_OPTION, ...options]);
			if (!choice) return;
			if (choice === NEW_SEARCH_OPTION) {
				await searchCuratorCommand.handler("", ctx);
				return;
			}

			const match = choice.match(/^\[([a-z0-9]+)\]/);
			if (!match) return;

			const selected = results.find((r) => r.id.startsWith(match[1]));
			if (!selected) return;

			const actions = ["View details", "Delete"];
			const action = await ctx.ui.select(`Result ${selected.id.slice(0, 6)}`, actions);

			if (action === "Delete") {
				deleteResult(selected.id);
				ctx.ui.notify(`Deleted ${selected.id.slice(0, 6)}`, "info");
			} else if (action === "View details") {
				let info = `ID: ${selected.id}\nType: ${selected.type}\nAge: ${Math.floor((Date.now() - selected.timestamp) / 60000)}m\n\n`;
				if (selected.type === "search" && selected.queries) {
					info += "Queries:\n";
					const queries = selected.queries.slice(0, 10);
					for (const q of queries) {
						info += `- "${q.query}" (${q.results.length} results)\n`;
					}
					if (selected.queries.length > 10) {
						info += `... and ${selected.queries.length - 10} more\n`;
					}
				}
				if (selected.type === "fetch" && selected.urls) {
					info += "URLs:\n";
					const urls = selected.urls.slice(0, 10);
					for (const u of urls) {
						const urlDisplay = u.url.length > 50 ? u.url.slice(0, 47) + "..." : u.url;
						info += `- ${urlDisplay} (${u.error || `${u.content.length} chars`})\n`;
					}
					if (selected.urls.length > 10) {
						info += `... and ${selected.urls.length - 10} more\n`;
					}
				}
				ctx.ui.notify(info, "info");
			}
		},
	});
}
