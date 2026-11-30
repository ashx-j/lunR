import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { platform } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { CuratorServerHandle } from "./curator-server.ts";
import { loadCuratorServer } from "./lazy.ts";
import { normalizeProviderInput, type PendingCurate, saveConfig } from "./web-config.ts";
import { extractDomain } from "./web-format.ts";
import {
	buildCurationCancelledReturn,
	buildSearchReturn,
	closeCurator,
	collectAllResultsAndUrls,
	ensureSummaryReview,
	filterByQueryIndices,
	generateSummaryForSelectedIndices,
	resolveSummaryForSubmit,
	rewriteSearchQuery,
	runSearch,
	type SearchReturnOptions,
	type WebAccessState,
} from "./web-state.ts";

export async function openInBrowser(pi: ExtensionAPI, url: string): Promise<void> {
	const plat = platform();
	const result =
		plat === "darwin"
			? await pi.exec("open", [url])
			: plat === "win32"
				? await pi.exec("cmd", ["/c", "start", "", url])
				: await pi.exec("xdg-open", [url]);
	if (result.code !== 0) {
		throw new Error(result.stderr || `Failed to open browser (exit code ${result.code})`);
	}
}

export interface GlimpseWindow {
	on(event: "closed", handler: () => void): void;
	on(event: "message", handler: (data: unknown) => void): void;
	on(event: "ready", handler: (info: { screen?: { visibleHeight?: number } }) => void): void;
	close(): void;
	_write(obj: Record<string, unknown>): void;
}

let glimpseOpen: ((html: string, opts: Record<string, unknown>) => GlimpseWindow) | null | undefined;

function findGlimpseMjs(): string | null {
	try {
		const req = createRequire(import.meta.url);
		return req.resolve("glimpseui");
	} catch {
		// Optional dependency.
	}
	try {
		const globalRoot = execFileSync("npm", ["root", "-g"], { encoding: "utf-8" }).trim();
		const entry = join(globalRoot, "glimpseui", "src", "glimpse.mjs");
		if (existsSync(entry)) return entry;
	} catch {
		// npm may be unavailable.
	}
	return null;
}

export async function getGlimpseOpen() {
	if (glimpseOpen !== undefined) return glimpseOpen;
	const resolved = findGlimpseMjs();
	if (resolved) {
		try {
			glimpseOpen = (await import(resolved)).open;
			return glimpseOpen;
		} catch {
			// Probe: glimpse failed to load, so the caller falls back to the browser.
		}
	}
	glimpseOpen = null;
	return glimpseOpen;
}

export function openInGlimpse(
	open: (html: string, opts: Record<string, unknown>) => GlimpseWindow,
	url: string,
	title: string,
): GlimpseWindow {
	const shellHTML = `<!DOCTYPE html>
<html>
<head><meta charset="UTF-8"><title>${title}</title></head>
<body style="margin:0; background:#1a1a2e;">
  <script>window.location.replace(${JSON.stringify(url)});</script>
</body>
</html>`;
	const win = open(shellHTML, {
		width: 800,
		height: 900,
		title,
	});

	let maxHeight = 1200;
	win.on("ready", (info) => {
		const visibleHeight = info?.screen?.visibleHeight;
		if (typeof visibleHeight === "number" && visibleHeight > 0) {
			maxHeight = Math.floor(visibleHeight * 0.85);
		}
	});
	win.on("message", (data) => {
		if (!data || typeof data !== "object") return;
		const msg = data as Record<string, unknown>;
		if (msg.type !== "resize" || typeof msg.height !== "number") return;
		const clamped = Math.max(400, Math.min(Math.round(msg.height), maxHeight));
		win._write({ type: "resize", width: 800, height: clamped });
	});

	return win;
}

/** Starts the curator server for a pending web_search call and opens it in Glimpse or the browser. */
export async function openCuratorBrowser(
	state: WebAccessState,
	callId: string,
	pc: PendingCurate,
	searchesComplete: boolean,
	ctx: ExtensionContext,
): Promise<void> {
	const { pi, pendingCurates, activeCurators, glimpseWins, curateKey } = state;
	if (pendingCurates.get(callId) !== pc) return;
	let handle: CuratorServerHandle | null = null;
	// lunr: declared before try so the catch below can reach it.
	const sendCuratorFallbackUpdate = (message: string) => {
		if (!handle) return;
		pc.onUpdate?.({
			content: [{ type: "text", text: `${message}\nOpen manually: ${handle.url}` }],
			details: {
				phase: "curator-fallback",
				progress: searchesComplete ? 1 : 0.5,
				curatorUrl: handle.url,
				timeoutSeconds: pc.timeoutSeconds,
				shortcut: curateKey,
				browserOpenError: pc.browserOpenError,
			},
		});
	};
	try {
		pc.phase = "curating";

		const searchAbort = new AbortController();
		const addSearchSignal = pc.signal ? AbortSignal.any([pc.signal, searchAbort.signal]) : searchAbort.signal;

		const sessionToken = randomUUID();
		const [{ startCuratorServer }] = await Promise.all([loadCuratorServer(), ensureSummaryReview(state)]);
		if (pendingCurates.get(callId) !== pc) return;
		handle = await startCuratorServer(
			{
				queries: pc.queryList,
				sessionToken,
				timeout: pc.timeoutSeconds,
				availableProviders: pc.availableProviders,
				defaultProvider: pc.defaultProvider,
				searchProvider: pc.searchProvider,
				summaryModels: pc.summaryModels,
				defaultSummaryModel: pc.defaultSummaryModel,
			},
			{
				async onSummarize(selectedQueryIndices, summarizeSignal, model, feedback) {
					if (pendingCurates.get(callId) !== pc) throw new Error("Curator session is no longer active.");
					pc.onUpdate?.({
						content: [{ type: "text", text: "Generating summary draft..." }],
						details: {
							phase: "generating-summary",
							progress: 0.9,
							curatorUrl: pc.curatorUrl,
							timeoutSeconds: pc.timeoutSeconds,
							shortcut: curateKey,
						},
					});
					const draft = await generateSummaryForSelectedIndices(
						state,
						selectedQueryIndices,
						pc.searchResults,
						pc.summaryContext,
						summarizeSignal,
						model,
						feedback,
					);
					if (pendingCurates.get(callId) !== pc) throw new Error("Curator session is no longer active.");
					pc.onUpdate?.({
						content: [{ type: "text", text: "Summary draft ready — waiting for approval..." }],
						details: {
							phase: "waiting-for-approval",
							progress: 1,
							curatorUrl: pc.curatorUrl,
							timeoutSeconds: pc.timeoutSeconds,
							shortcut: curateKey,
						},
					});
					return draft;
				},
				onSubmit(payload) {
					if (pendingCurates.get(callId) !== pc) return;
					searchAbort.abort();
					const filtered =
						payload.selectedQueryIndices.length > 0
							? filterByQueryIndices(payload.selectedQueryIndices, pc.searchResults)
							: collectAllResultsAndUrls(pc.searchResults);
					const filteredInline = pc.allInlineContent.filter((c) => filtered.urls.includes(c.url));
					const base: SearchReturnOptions = {
						queryList: filtered.results.map((r) => r.query),
						results: filtered.results,
						urls: filtered.urls,
						includeContent: pc.includeContent,
						inlineContent: filteredInline.length > 0 ? filteredInline : undefined,
						curated: true,
						curatedFrom: pc.searchResults.size,
					};
					if (!payload.rawResults) {
						const resolvedSummary = resolveSummaryForSubmit(state, payload, pc.searchResults);
						base.workflow = pc.workflow;
						base.approvedSummary = resolvedSummary.approvedSummary;
						base.summaryMeta = resolvedSummary.summaryMeta;
					}
					pc.finish(buildSearchReturn(state, base));
					closeCurator(state, callId);
				},
				onCancel(reason) {
					if (pendingCurates.get(callId) !== pc) return;
					searchAbort.abort();
					if (reason === "timeout") {
						const resolvedSummary = resolveSummaryForSubmit(
							state,
							{ selectedQueryIndices: [], summary: undefined, summaryMeta: undefined },
							pc.searchResults,
						);
						const all = collectAllResultsAndUrls(pc.searchResults);
						const filteredInline = pc.allInlineContent.filter((c) => all.urls.includes(c.url));
						pc.finish(
							buildSearchReturn(state, {
								queryList: all.results.map((r) => r.query),
								results: all.results,
								urls: all.urls,
								includeContent: pc.includeContent,
								inlineContent: filteredInline.length > 0 ? filteredInline : undefined,
								curated: true,
								curatedFrom: pc.searchResults.size,
								workflow: pc.workflow,
								approvedSummary: resolvedSummary.approvedSummary,
								summaryMeta: resolvedSummary.summaryMeta,
							}),
						);
					} else {
						const conn = activeCurators.get(callId)?.getConnectionState();
						pc.finish(
							buildCurationCancelledReturn(reason, {
								queries: Array.from(pc.searchResults.values()),
								queryCount: pc.queryList.length,
								browserConnected: conn?.browserConnected,
								lastHeartbeatAgeMs: conn?.lastHeartbeatAgeMs,
								curatorUrl: pc.curatorUrl,
								browserOpenError: pc.browserOpenError,
							}),
						);
					}
					closeCurator(state, callId);
				},
				onProviderChange(provider) {
					if (pendingCurates.get(callId) !== pc) return;
					const normalized = normalizeProviderInput(provider);
					if (!normalized || normalized === "auto") return;
					pc.defaultProvider = normalized;
					pc.searchProvider = normalized;
					try {
						saveConfig({ provider: normalized });
					} catch (err) {
						const message = err instanceof Error ? err.message : String(err);
						console.error(`Failed to persist default provider: ${message}`);
					}
				},
				async onAddSearch(query, queryIndex, provider) {
					if (pendingCurates.get(callId) !== pc) throw new Error("Curator session is no longer active.");
					const normalizedProvider = normalizeProviderInput(provider);
					const requestedProvider =
						!normalizedProvider || normalizedProvider === "auto" ? pc.searchProvider : normalizedProvider;
					try {
						const {
							answer,
							results,
							inlineContent,
							provider: actualProvider,
						} = await runSearch(state, query, {
							provider: requestedProvider,
							numResults: pc.numResults,
							recencyFilter: pc.recencyFilter,
							domainFilter: pc.domainFilter,
							includeContent: pc.includeContent,
							signal: addSearchSignal,
							extensionContext: ctx,
						});
						if (pendingCurates.get(callId) !== pc) throw new Error("Curator session is no longer active.");
						pc.searchResults.set(queryIndex, { query, answer, results, error: null, provider: actualProvider });
						if (inlineContent) pc.allInlineContent.push(...inlineContent);
						return {
							answer,
							results: results.map((r) => ({ title: r.title, url: r.url, domain: extractDomain(r.url) })),
							provider: actualProvider,
						};
					} catch (err) {
						const message = err instanceof Error ? err.message : String(err);
						if (pendingCurates.get(callId) === pc) {
							pc.searchResults.set(queryIndex, {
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
					if (pendingCurates.get(callId) !== pc) throw new Error("Curator session is no longer active.");
					return rewriteSearchQuery(query, pc.summaryContext, rewriteSignal);
				},
			},
		);

		if (pendingCurates.get(callId) !== pc) {
			handle.close();
			return;
		}

		activeCurators.set(callId, handle);
		pc.curatorUrl = handle.url;

		for (const [qi, data] of pc.searchResults) {
			if (data.error) {
				handle.pushError(qi, data.error, data.provider);
			} else {
				handle.pushResult(qi, {
					answer: data.answer,
					results: data.results.map((r) => ({ title: r.title, url: r.url, domain: extractDomain(r.url) })),
					provider: data.provider || pc.defaultProvider,
				});
			}
		}
		if (searchesComplete) handle.searchesDone();

		pc.onUpdate?.({
			content: [
				{
					type: "text",
					text: searchesComplete
						? "Waiting for summary approval in browser..."
						: "Searches streaming to browser...",
				},
			],
			details: {
				phase: "curating",
				progress: searchesComplete ? 1 : 0.5,
				curatorUrl: handle.url,
				timeoutSeconds: pc.timeoutSeconds,
				shortcut: curateKey,
			},
		});

		const open = platform() === "darwin" ? await getGlimpseOpen() : null;
		if (open) {
			try {
				const win = openInGlimpse(open, handle.url, "Search Curator");
				glimpseWins.set(callId, win);
				win.on("closed", () => {
					if (glimpseWins.get(callId) === win) {
						glimpseWins.delete(callId);
						closeCurator(state, callId);
					}
				});
				return;
			} catch (err) {
				const message = err instanceof Error ? err.message : String(err);
				console.error(`Failed to open Glimpse curator window: ${message}`);
				glimpseWins.delete(callId);
			}
		}
		await openInBrowser(pi, handle.url);
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		console.error(`Failed to open curator UI: ${message}`);
		if (handle && activeCurators.get(callId) === handle && pendingCurates.get(callId) === pc) {
			pc.browserOpenError = message;
			sendCuratorFallbackUpdate("Search curator is running, but the browser did not open automatically.");
		} else if (pendingCurates.get(callId) === pc || (handle && activeCurators.get(callId) === handle)) {
			closeCurator(state, callId);
		}
	}
}
