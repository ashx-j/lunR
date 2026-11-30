import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import type { AgentToolResult, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { KeyId } from "@earendil-works/pi-tui";
import type { ExtractedContent } from "./extract.ts";
import type { ResolvedSearchProvider, SearchProvider } from "./gemini-search.ts";
import {
	loadBrave,
	loadExa,
	loadGeminiApi,
	loadOpenAISearch,
	loadParallel,
	loadPerplexity,
	loadTavily,
} from "./lazy.ts";
import { collectSearchQueries } from "./render-search-chrome.ts";
import type { QueryResultData } from "./storage.ts";
import type { SummaryGenerationContext } from "./summary-review.ts";
import { getWebSearchConfigDir, getWebSearchConfigPath } from "./utils.ts";

const WEB_SEARCH_CONFIG_PATH = getWebSearchConfigPath();

interface WebSearchConfig {
	provider?: string;
	workflow?: string;
	curatorTimeoutSeconds?: unknown;
	summaryModel?: string;
	webSearch?: {
		enabled?: boolean;
	};
	shortcuts?: {
		curate?: KeyId;
		activity?: KeyId;
	};
	ssrf?: {
		/** CIDR ranges exempted from the SSRF guard (e.g. fake-IP proxy ranges). */
		allowRanges?: string[];
	};
}

interface ProviderAvailability {
	openai: boolean;
	brave: boolean;
	parallel: boolean;
	tavily: boolean;
	perplexity: boolean;
	exa: boolean;
	gemini: boolean;
}

export type WebSearchWorkflow = "none" | "summary-review" | "auto-summary";
export type CuratorWorkflow = "summary-review";
export type SummaryWorkflow = "summary-review" | "auto-summary";

export interface CuratorBootstrap {
	availableProviders: ProviderAvailability;
	defaultProvider: ResolvedSearchProvider;
	timeoutSeconds: number;
}

export function loadConfig(): WebSearchConfig {
	if (!existsSync(WEB_SEARCH_CONFIG_PATH)) return {};
	const raw = readFileSync(WEB_SEARCH_CONFIG_PATH, "utf-8");
	try {
		return JSON.parse(raw) as WebSearchConfig;
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		throw new Error(`Failed to parse ${WEB_SEARCH_CONFIG_PATH}: ${message}`);
	}
}

export function saveConfig(updates: Partial<WebSearchConfig>): void {
	let config: Record<string, unknown> = {};
	if (existsSync(WEB_SEARCH_CONFIG_PATH)) {
		const raw = readFileSync(WEB_SEARCH_CONFIG_PATH, "utf-8");
		try {
			config = JSON.parse(raw) as Record<string, unknown>;
		} catch (err) {
			const message = err instanceof Error ? err.message : String(err);
			throw new Error(`Failed to parse ${WEB_SEARCH_CONFIG_PATH}: ${message}`);
		}
	}

	Object.assign(config, updates);
	const dir = getWebSearchConfigDir();
	if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
	writeFileSync(WEB_SEARCH_CONFIG_PATH, JSON.stringify(config, null, 2) + "\n");
}

export const DEFAULT_SHORTCUTS: { curate: KeyId; activity: KeyId } = {
	curate: "ctrl+shift+s",
	activity: "ctrl+shift+w",
};
const DEFAULT_CURATOR_TIMEOUT_SECONDS = 20;
const MAX_CURATOR_TIMEOUT_SECONDS = 600;

export function loadConfigForExtensionInit(): WebSearchConfig {
	try {
		return loadConfig();
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		console.error(`[pi-web-access] ${message}`);
		return {};
	}
}

export function normalizeProviderInput(value: unknown): SearchProvider | undefined {
	if (value === undefined) return undefined;
	if (typeof value !== "string") return "auto";
	const normalized = value.trim().toLowerCase();
	const valid: SearchProvider[] = ["auto", "openai", "brave", "parallel", "tavily", "exa", "perplexity", "gemini"];
	return valid.includes(normalized as SearchProvider) ? (normalized as SearchProvider) : "auto";
}

function normalizeCuratorTimeoutSeconds(value: unknown): number | undefined {
	if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
	const normalized = Math.floor(value);
	if (normalized < 1) return undefined;
	return Math.min(normalized, MAX_CURATOR_TIMEOUT_SECONDS);
}

export function resolveWorkflow(input: unknown, hasUI: boolean): WebSearchWorkflow {
	const normalized = typeof input === "string" ? input.trim().toLowerCase() : "";
	if (normalized === "auto-summary") return "auto-summary";
	if (!hasUI) return "none";
	if (normalized === "none") return "none";
	return "summary-review";
}

export function normalizeQueryList(queryList: unknown[]): string[] {
	return collectSearchQueries({ queries: queryList });
}

function getCuratorTimeoutSeconds(): number {
	const source = loadConfig();
	return normalizeCuratorTimeoutSeconds(source.curatorTimeoutSeconds) ?? DEFAULT_CURATOR_TIMEOUT_SECONDS;
}

async function getProviderAvailability(ctx: ExtensionContext): Promise<ProviderAvailability> {
	const [openaiMod, braveMod, parallelMod, tavilyMod, perplexityMod, exaMod, geminiApiMod] = await Promise.all([
		loadOpenAISearch(),
		loadBrave(),
		loadParallel(),
		loadTavily(),
		loadPerplexity(),
		loadExa(),
		loadGeminiApi(),
	]);

	return {
		openai: await openaiMod.isOpenAISearchAvailable(ctx),
		brave: braveMod.isBraveAvailable(),
		parallel: parallelMod.isParallelAvailable(),
		tavily: tavilyMod.isTavilyAvailable(),
		perplexity: perplexityMod.isPerplexityAvailable(),
		exa: exaMod.isExaAvailable(),
		gemini: geminiApiMod.isGeminiApiAvailable(),
	};
}

function shouldPreferOpenAI(options?: Pick<PendingCurate, "numResults" | "recencyFilter">): boolean {
	if (!options) return true;
	if (options.recencyFilter) return false;
	if (
		typeof options.numResults === "number" &&
		Number.isFinite(options.numResults) &&
		Math.floor(options.numResults) !== 5
	) {
		return false;
	}
	return true;
}

export async function loadCuratorBootstrap(
	requestedProvider: unknown,
	ctx: ExtensionContext,
	options?: Pick<PendingCurate, "numResults" | "recencyFilter">,
): Promise<CuratorBootstrap> {
	const availableProviders = await getProviderAvailability(ctx);
	return {
		availableProviders,
		defaultProvider: resolveProvider(requestedProvider, availableProviders, options),
		timeoutSeconds: getCuratorTimeoutSeconds(),
	};
}

function firstAvailableProvider(
	available: ProviderAvailability,
	preferOpenAI: boolean,
	fallback: ResolvedSearchProvider,
): ResolvedSearchProvider {
	if (preferOpenAI && available.openai) return "openai";
	if (available.exa) return "exa";
	if (available.brave) return "brave";
	if (available.parallel) return "parallel";
	if (available.tavily) return "tavily";
	if (available.perplexity) return "perplexity";
	if (available.gemini) return "gemini";
	return fallback;
}

function resolveProvider(
	requested: unknown,
	available: ProviderAvailability,
	options?: Pick<PendingCurate, "numResults" | "recencyFilter">,
): ResolvedSearchProvider {
	const provider = normalizeProviderInput(requested ?? loadConfig().provider ?? "auto") ?? "auto";
	const preferOpenAI = shouldPreferOpenAI(options);

	if (provider === "auto") {
		return firstAvailableProvider(available, preferOpenAI, "exa");
	}
	if (provider === "openai" && !available.openai) {
		return firstAvailableProvider(available, false, "openai");
	}
	if (provider === "brave" && !available.brave) {
		return firstAvailableProvider(available, preferOpenAI, "brave");
	}
	if (provider === "parallel" && !available.parallel) {
		return firstAvailableProvider(available, preferOpenAI, "parallel");
	}
	if (provider === "tavily" && !available.tavily) {
		return firstAvailableProvider(available, preferOpenAI, "tavily");
	}
	if (provider === "exa" && !available.exa) {
		return firstAvailableProvider(available, preferOpenAI, "exa");
	}
	if (provider === "perplexity" && !available.perplexity) {
		return firstAvailableProvider(available, preferOpenAI, "perplexity");
	}
	if (provider === "gemini" && !available.gemini) {
		return firstAvailableProvider(available, preferOpenAI, "gemini");
	}
	return provider;
}

export interface PendingCurate {
	phase: "searching" | "curating";
	workflow: CuratorWorkflow;
	summaryContext: SummaryGenerationContext;
	searchResults: Map<number, QueryResultData>;
	allInlineContent: ExtractedContent[];
	queryList: string[];
	includeContent: boolean;
	numResults?: number;
	recencyFilter?: "day" | "week" | "month" | "year";
	domainFilter?: string[];
	availableProviders: ProviderAvailability;
	defaultProvider: ResolvedSearchProvider;
	searchProvider: SearchProvider;
	summaryModels: Array<{ value: string; label: string }>;
	defaultSummaryModel: string | null;
	timeoutSeconds: number;
	curatorUrl?: string;
	onUpdate:
		| ((update: { content: Array<{ type: string; text: string }>; details?: Record<string, unknown> }) => void)
		| undefined;
	signal: AbortSignal | undefined;
	abortSearches: () => void;
	finish: (value: AgentToolResult<unknown>) => void;
	cancel: (reason?: "user" | "stale") => void;
	browserPromise?: Promise<void>;
	browserOpenError?: string;
}
