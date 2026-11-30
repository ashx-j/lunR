import type { Theme } from "@earendil-works/pi-coding-agent";
import { Box, Text, truncateToWidth } from "@earendil-works/pi-tui";
import type { ActivityEntry } from "./activity.ts";
import type { ExtractedContent } from "./extract.ts";
import type { SearchResult } from "./perplexity.ts";
import type { SearchErrorPlan } from "./render-search-error.ts";
import type { QueryResultData } from "./storage.ts";
import type { SummaryWorkflow } from "./web-config.ts";

/** Shared collapsed/expanded renderer for an error/cancel plan produced by
 * buildSearchErrorPlan(). Used by every tool renderResult's error branch so
 * Ctrl+O (app.tools.expand) reveals diagnostics instead of a dead-end single line. */
export function renderSearchErrorPlan(plan: SearchErrorPlan, expanded: boolean, theme: Pick<Theme, "fg" | "bg">) {
	if (expanded) {
		return new Text(
			plan.expanded.map((l, i) => (i === 0 ? theme.fg("error", l) : theme.fg("toolOutput", l))).join("\n"),
			0,
			0,
		);
	}
	const box = new Box(1, 0, (t) => theme.bg("toolErrorBg", t));
	box.addChild(new Text(theme.fg("error", plan.expanded[0]), 0, 0));
	for (const line of plan.collapsed) {
		box.addChild(new Text(theme.fg("dim", line), 0, 0));
	}
	if (plan.expandHint) {
		box.addChild(new Text(theme.fg("muted", plan.expandHint), 0, 0));
	}
	return box;
}

type WebSearchQueryDetail = {
	query: string;
	provider: string | null;
	answer: string | null;
	sources: Array<{ title: string; url: string }>;
	error: string | null;
};

// The web_search result details its renderers read.
export type WebSearchDetails = {
	queryCount?: number;
	successfulQueries?: number;
	totalResults?: number;
	error?: string;
	fetchId?: string;
	fetchUrls?: string[];
	phase?: string;
	progress?: number;
	currentQuery?: string;
	curated?: boolean;
	curatedFrom?: number;
	curatedQueries?: WebSearchQueryDetail[];
	cancelled?: boolean;
	cancelReason?: string;
	browserConnected?: boolean;
	lastHeartbeatAgeMs?: number | null;
	cancelledQueries?: import("./render-search-error.ts").CancelledQueryDetail[];
	curatorUrl?: string;
	browserOpenError?: string;
	timeoutSeconds?: number;
	shortcut?: string;
	summary?: {
		text: string;
		workflow: SummaryWorkflow;
		model: string | null;
		durationMs: number;
		tokenEstimate: number;
		fallbackUsed: boolean;
		fallbackReason?: string;
		edited?: boolean;
	};
};

// The fetch_content result details its renderers read.
export type FetchContentDetails = {
	urlCount?: number;
	successful?: number;
	totalChars?: number;
	error?: string;
	title?: string;
	truncated?: boolean;
	responseId?: string;
	phase?: string;
	progress?: number;
	hasImage?: boolean;
	imageCount?: number;
	prompt?: string;
	timestamp?: string;
	frames?: number;
	duration?: number;
	urls?: string[];
};

export const MAX_INLINE_CONTENT = 30000; // Content returned directly to agent

export function stripThumbnails(results: ExtractedContent[]): ExtractedContent[] {
	return results.map(({ thumbnail, frames, ...rest }) => rest);
}

export function formatSearchSummary(results: SearchResult[], answer: string): string {
	let output = answer ? `${answer}\n\n---\n\n**Sources:**\n` : "";
	output += results.map((r, i) => `${i + 1}. ${r.title}\n   ${r.url}`).join("\n\n");
	return output;
}

export function duplicateQuerySet(results: QueryResultData[]): Set<string> {
	const counts = new Map<string, number>();
	for (const result of results) {
		counts.set(result.query, (counts.get(result.query) ?? 0) + 1);
	}
	const duplicates = new Set<string>();
	for (const [query, count] of counts) {
		if (count > 1) duplicates.add(query);
	}
	return duplicates;
}

export function formatQueryHeader(query: string, provider: string | undefined, duplicateQueries: Set<string>): string {
	const suffix = duplicateQueries.has(query) && provider ? ` (${provider})` : "";
	return `## Query: "${query}"${suffix}\n\n`;
}

export function hasFullInlineCoverage(urls: string[], inlineContent: ExtractedContent[] | undefined): boolean {
	if (!inlineContent || inlineContent.length === 0) return false;
	const coveredUrls = new Set(inlineContent.map((c) => c.url));
	return urls.every((url) => coveredUrls.has(url));
}

export function formatFullResults(queryData: QueryResultData): string {
	let output = `## Results for: "${queryData.query}"\n\n`;
	if (queryData.answer) {
		output += `${queryData.answer}\n\n---\n\n`;
	}
	for (const r of queryData.results) {
		output += `### ${r.title}\n${r.url}\n\n`;
	}
	return output;
}

export function extractDomain(url: string): string {
	try {
		return new URL(url).hostname;
	} catch {
		return url;
	}
}

export function formatEntryLine(entry: ActivityEntry, theme: Pick<Theme, "fg">): string {
	const typeStr = entry.type === "api" ? "API" : "GET";
	const target =
		entry.type === "api"
			? `"${truncateToWidth(entry.query || "", 28, "")}"`
			: truncateToWidth(entry.url?.replace(/^https?:\/\//, "") || "", 30, "");

	const duration = entry.endTime
		? `${((entry.endTime - entry.startTime) / 1000).toFixed(1)}s`
		: `${((Date.now() - entry.startTime) / 1000).toFixed(1)}s`;

	let statusStr: string;
	let indicator: string;
	if (entry.error) {
		statusStr = "err";
		indicator = theme.fg("error", "✗");
	} else if (entry.status === null) {
		statusStr = "...";
		indicator = theme.fg("warning", "⋯");
	} else if (entry.status === 0) {
		statusStr = "abort";
		indicator = theme.fg("muted", "○");
	} else {
		statusStr = String(entry.status);
		indicator = entry.status >= 200 && entry.status < 300 ? theme.fg("success", "✓") : theme.fg("error", "✗");
	}

	return `${typeStr.padEnd(4)} ${target.padEnd(32)} ${statusStr.padStart(5)} ${duration.padStart(5)} ${indicator}`;
}
