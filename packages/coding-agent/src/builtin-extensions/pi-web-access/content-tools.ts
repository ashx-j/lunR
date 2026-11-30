import type { AgentToolResult } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import type { ExtractedContent } from "./extract.ts";
import { contentPage } from "./content-page.ts";
import { normalizeFetchContentParams } from "./fetch-params.ts";
import { generateId, type QueryResultData, type StoredSearchData } from "./storage.ts";
import { loadExtract } from "./lazy.ts";
import { buildSearchErrorPlan } from "./render-search-error.ts";
import {
	collectFetchUrls,
	formatFetchCallTitle,
	formatFetchChrome,
	formatFetchDetail,
} from "./render-search-chrome.ts";
import {
	GroupedCallText,
	toolGroupTree,
	toolStatusDotFromContext,
} from "../../modes/interactive/tool-renderers/render-utils.ts";
import {
	type FetchContentDetails,
	formatFullResults,
	MAX_INLINE_CONTENT,
	renderSearchErrorPlan,
	stripThumbnails,
} from "./web-format.ts";
import { assertActiveRequest, registerWebTool, type WebAccessState } from "./web-state.ts";

/** Registers fetch_content, which extracts URLs, YouTube, GitHub repos and local videos and stores the result. */
export function registerFetchContentTool(state: WebAccessState) {
	const { pi, storeResult } = state;
	registerWebTool(state, {
		name: "fetch_content",
		label: "Fetch Content",
		description:
			"Fetch URL(s) and extract readable content as markdown. Prefer fetch_content for reading URLs and web_search for discovery. The browser tool handles JavaScript-rendered inspection and explicit website interactions when enabled; it is not an automatic fallback, and interaction tasks do not require a preliminary fetch. Supports YouTube video transcripts (with thumbnail), GitHub repository contents, and local video files (with frame thumbnail). Video frames can be extracted via timestamp/range or sampled across the entire video with frames alone. Falls back to Gemini for pages that block bots or fail Readability extraction. For YouTube and video files: ALWAYS pass the user's specific question via the prompt parameter — this directs the AI to focus on that aspect of the video, producing much better results than a generic extraction. Content is always stored and can be retrieved with get_search_content.",
		promptSnippet:
			"Use to extract readable content from URL(s), YouTube, GitHub repos, or local videos. For video questions, pass the user's exact question in prompt.",
		parameters: Type.Object({
			url: Type.Optional(Type.String({ description: "Single URL to fetch" })),
			urls: Type.Optional(Type.Array(Type.String(), { description: "Multiple URLs (parallel)" })),
			forceClone: Type.Optional(
				Type.Boolean({
					description: "Force cloning large GitHub repositories that exceed the size threshold",
				}),
			),
			prompt: Type.Optional(
				Type.String({
					description:
						"Question or instruction for video analysis (YouTube and video files). Pass the user's specific question here — e.g. 'describe the book shown at the advice for beginners section'. Without this, a generic transcript extraction is used which may miss what the user is asking about.",
				}),
			),
			timestamp: Type.Optional(
				Type.String({
					description:
						"Extract video frame(s) at a timestamp or time range. Single: '1:23:45', '23:45', or '85' (seconds). Range: '23:41-25:00' extracts evenly-spaced frames across that span (default 6). Use frames with ranges to control density; single+frames uses a fixed 5s interval. YouTube requires yt-dlp + ffmpeg; local videos require ffmpeg. Use a range when you know the approximate area but not the exact moment — you'll get a contact sheet to visually identify the right frame.",
				}),
			),
			frames: Type.Optional(
				Type.Integer({
					minimum: 1,
					maximum: 12,
					description:
						"Number of frames to extract. Use with timestamp range for custom density, with single timestamp to get N frames at 5s intervals, or alone to sample across the entire video. Requires yt-dlp + ffmpeg for YouTube, ffmpeg for local video.",
				}),
			),
			model: Type.Optional(
				Type.String({
					description:
						"Override the Gemini model for video/YouTube analysis (e.g. 'gemini-2.5-flash', 'gemini-3-flash-preview'). Defaults to config or gemini-3-flash-preview.",
				}),
			),
		}),

		async execute(_toolCallId, params, incomingSignal, onUpdate) {
			const generation = state.sessionGeneration;
			const signal = incomingSignal
				? AbortSignal.any([incomingSignal, state.sessionAbort.signal])
				: state.sessionAbort.signal;
			assertActiveRequest(state, generation, signal);
			const { urlList, options } = normalizeFetchContentParams(params);
			if (urlList.length === 0) {
				return {
					content: [{ type: "text", text: "Error: No URL provided." }],
					details: { error: "No URL provided" },
				};
			}

			onUpdate?.({
				content: [{ type: "text", text: `Fetching ${urlList.length} URL(s)...` }],
				details: { phase: "fetch", progress: 0 },
			});

			const { fetchAllContent } = await loadExtract();
			if (signal?.aborted) {
				return {
					content: [{ type: "text", text: "Error: Aborted" }],
					details: { error: "Aborted", urls: urlList, urlCount: urlList.length, successful: 0 },
				};
			}
			const fetchResults = await fetchAllContent(urlList, signal, options);
			assertActiveRequest(state, generation, signal);
			const successful = fetchResults.filter((r) => !r.error).length;
			const totalChars = fetchResults.reduce((sum, r) => sum + r.content.length, 0);

			// ALWAYS store results (even for single URL)
			const responseId = generateId();
			const data: StoredSearchData = {
				id: responseId,
				type: "fetch",
				timestamp: Date.now(),
				urls: stripThumbnails(fetchResults),
			};
			storeResult(responseId, data);
			pi.appendEntry("web-search-results", data);

			// Single URL: return content directly (possibly truncated) with responseId
			if (urlList.length === 1) {
				const result = fetchResults[0];
				if (result.error) {
					return {
						content: [{ type: "text", text: `Error: ${result.error}` }],
						details: {
							urls: urlList,
							urlCount: 1,
							successful: 0,
							error: result.error,
							responseId,
							prompt: params.prompt,
							timestamp: params.timestamp,
							frames: params.frames,
						},
					};
				}

				const fullLength = result.content.length;
				const truncated = fullLength > MAX_INLINE_CONTENT;
				let output = truncated
					? result.content.slice(0, MAX_INLINE_CONTENT) + "\n\n[Content truncated...]"
					: result.content;

				if (truncated) {
					output +=
						`\n\n---\nShowing ${MAX_INLINE_CONTENT} of ${fullLength} chars. ` +
						`Use get_search_content({ responseId: "${responseId}", urlIndex: 0 }) for stored content. Follow nextOffset if truncated.`;
				}

				const content: AgentToolResult<unknown>["content"] = [];
				if (result.frames?.length) {
					for (const frame of result.frames) {
						content.push({ type: "image", data: frame.data, mimeType: frame.mimeType });
						content.push({ type: "text", text: `Frame at ${frame.timestamp}` });
					}
				} else if (result.thumbnail) {
					content.push({ type: "image", data: result.thumbnail.data, mimeType: result.thumbnail.mimeType });
				}
				content.push({ type: "text", text: output });

				const imageCount = (result.frames?.length ?? 0) + (result.thumbnail ? 1 : 0);
				return {
					content,
					details: {
						urls: urlList,
						urlCount: 1,
						successful: 1,
						totalChars: fullLength,
						title: result.title,
						responseId,
						truncated,
						hasImage: imageCount > 0,
						imageCount,
						prompt: params.prompt,
						timestamp: params.timestamp,
						frames: params.frames,
						duration: result.duration,
					},
				};
			}

			// Multi-URL: existing behavior (summary + responseId)
			let output = "## Fetched URLs\n\n";
			for (const { url, title, content, error } of fetchResults) {
				if (error) {
					output += `- ${url}: Error - ${error}\n`;
				} else {
					output += `- ${title || url} (${content.length} chars)\n`;
				}
			}
			output += `\n---\nUse get_search_content({ responseId: "${responseId}", urlIndex: 0 }) to retrieve stored content. Follow nextOffset if truncated.`;

			return {
				content: [{ type: "text", text: output }],
				details: { urls: urlList, urlCount: urlList.length, successful, totalChars, responseId },
			};
		},

		renderCall(args, theme, context) {
			// lunr: collapsed header is one line (title · count). URL list lives in expanded renderResult.
			const urlList = collectFetchUrls(args as { url?: string; urls?: string[] });
			const compact = Boolean(context && !context.isPartial && !context.expanded && !context.isError);
			const call = formatFetchCallTitle(urlList);
			if (call.empty) {
				return new Text(theme.fg("toolTitle", theme.bold("fetch ")) + theme.fg("error", "(no URL)"), 0, 0);
			}
			const detail = formatFetchDetail(
				urlList,
				compact ? (context?.result?.details as FetchContentDetails | undefined) : undefined,
			);
			const header = new GroupedCallText("", 0, 0);
			header.setCall({
				role: context?.groupRole ?? "singleton",
				compact,
				tree: context ? toolGroupTree(context) : false,
				dot: context ? toolStatusDotFromContext(context, theme) : theme.fg("success", "●"),
				title: theme.fg("toolTitle", theme.bold("fetch")),
				detail: theme.fg("accent", detail),
			});
			return header;
		},

		renderResult(result, { expanded, isPartial }, theme, context) {
			const details = result.details as FetchContentDetails;

			if (isPartial) {
				const progress = details?.progress ?? 0;
				const bar = "\u2588".repeat(Math.floor(progress * 10)) + "\u2591".repeat(10 - Math.floor(progress * 10));
				return new Text(theme.fg("accent", `[${bar}] ${details?.phase || "fetching"}`), 0, 0);
			}

			if (details?.error) {
				const fd = details as typeof details & { urls?: string[] };
				const extras: string[] = [];
				if (typeof fd.urlCount === "number" || typeof fd.successful === "number") {
					extras.push(`urls: ${fd.successful ?? 0}/${fd.urlCount ?? 0} succeeded`);
				}
				if (fd.responseId) extras.push(`response id: ${fd.responseId}`);
				if (fd.urls && fd.urls.length > 0) {
					for (const u of fd.urls.slice(0, 8)) extras.push(`  \u25b8 ${u}`);
					if (fd.urls.length > 8) extras.push(`  ... and ${fd.urls.length - 8} more`);
				}
				const plan = buildSearchErrorPlan({ error: details.error, extraLines: extras });
				if (plan) return renderSearchErrorPlan(plan, expanded, theme);
				return new Text(theme.fg("error", `Error: ${details.error}`), 0, 0);
			}

			// lunr: collapsed = count/status only. Expanded = URL list, no markdown/prompt/frames.
			const urlList = collectFetchUrls(context?.args);
			const fallbackUrls = Array.isArray(details?.urls) ? details.urls : [];
			const chrome = formatFetchChrome({
				urls: urlList.length > 0 ? urlList : fallbackUrls,
				details,
				expanded,
			});
			const statusColor = expanded
				? "accent"
				: (details?.successful ?? 0) > 0 || details?.urlCount === 1
					? "success"
					: "error";
			return new Text(chrome.result.map((line) => theme.fg(statusColor, line)).join("\n"), 0, 0);
		},
	});
}

/** Registers get_search_content, which pages through results stored by web_search and fetch_content. */
export function registerGetSearchContentTool(state: WebAccessState) {
	const { getResult } = state;
	registerWebTool(state, {
		name: "get_search_content",
		label: "Get Search Content",
		description:
			"Retrieve stored web_search or fetch_content text in pages capped at 50 KiB and 2,000 lines. Reuse responseId and selectors with nextOffset to continue. Available-selector lists and errors are paginated too.",
		promptSnippet:
			"Retrieve stored text with responseId and query/url selectors. If truncated, repeat with offset=nextOffset and the same selectors. Each page is at most 50 KiB/2,000 lines.",
		parameters: Type.Object({
			offset: Type.Optional(
				Type.Integer({
					minimum: 0,
					description:
						"UTF-8 byte offset, starting at 0. Use nextOffset from the previous page with unchanged selectors.",
				}),
			),
			responseId: Type.String({ description: "The responseId from web_search or fetch_content" }),
			query: Type.Optional(Type.String({ description: "Get content for this query (web_search)" })),
			queryIndex: Type.Optional(Type.Number({ description: "Get content for query at index" })),
			url: Type.Optional(Type.String({ description: "Get content for this URL" })),
			urlIndex: Type.Optional(Type.Number({ description: "Get content for URL at index" })),
		}),

		async execute(_toolCallId, params) {
			const reply = (text: string, details: Record<string, unknown>) => contentPage(text, params.offset, details);
			const data = getResult(params.responseId);
			if (!data) {
				return reply(`Error: No stored results for "${params.responseId}"`, {
					error: "Not found",
					responseId: params.responseId,
				});
			}

			if (data.type === "search" && data.queries) {
				let queryData: QueryResultData | undefined;

				if (params.query !== undefined) {
					queryData = data.queries.find((q) => q.query === params.query);
					if (!queryData) {
						const available = data.queries.map((q) => `"${q.query}"`).join(", ");
						return reply(`Query "${params.query}" not found. Available: ${available}`, {
							error: "Query not found",
						});
					}
				} else if (params.queryIndex !== undefined) {
					queryData = data.queries[params.queryIndex];
					if (!queryData) {
						return reply(`Index ${params.queryIndex} out of range (0-${data.queries.length - 1})`, {
							error: "Index out of range",
						});
					}
				} else {
					const available = data.queries.map((q, i) => `${i}: "${q.query}"`).join(", ");
					return reply(`Specify query or queryIndex. Available: ${available}`, { error: "No query specified" });
				}

				if (queryData.error) {
					return reply(`Error for "${queryData.query}": ${queryData.error}`, {
						error: queryData.error,
						query: queryData.query,
					});
				}

				return reply(formatFullResults(queryData), {
					query: queryData.query,
					resultCount: queryData.results.length,
				});
			}

			if (data.type === "fetch" && data.urls) {
				let urlData: ExtractedContent | undefined;

				if (params.url !== undefined) {
					urlData = data.urls.find((u) => u.url === params.url);
					if (!urlData) {
						const available = data.urls.map((u) => u.url).join("\n  ");
						return reply(`URL not found. Available:\n  ${available}`, { error: "URL not found" });
					}
				} else if (params.urlIndex !== undefined) {
					urlData = data.urls[params.urlIndex];
					if (!urlData) {
						return reply(`Index ${params.urlIndex} out of range (0-${data.urls.length - 1})`, {
							error: "Index out of range",
						});
					}
				} else {
					const available = data.urls.map((u, i) => `${i}: ${u.url}`).join("\n  ");
					return reply(`Specify url or urlIndex. Available:\n  ${available}`, { error: "No URL specified" });
				}

				if (urlData.error) {
					return reply(`Error for ${urlData.url}: ${urlData.error}`, { error: urlData.error, url: urlData.url });
				}

				return reply(`# ${urlData.title}\n\n${urlData.content}`, {
					url: urlData.url,
					title: urlData.title,
					contentLength: urlData.content.length,
				});
			}

			return reply("Invalid stored data format", { error: "Invalid data" });
		},

		renderCall(args, theme) {
			const { responseId, query, queryIndex, url, urlIndex } = args as {
				responseId: string;
				query?: string;
				queryIndex?: number;
				url?: string;
				urlIndex?: number;
			};
			let target = "";
			if (query) target = `query="${query}"`;
			else if (queryIndex !== undefined) target = `queryIndex=${queryIndex}`;
			else if (url) target = url.length > 30 ? url.slice(0, 27) + "..." : url;
			else if (urlIndex !== undefined) target = `urlIndex=${urlIndex}`;
			return new Text(
				theme.fg("toolTitle", theme.bold("get_content ")) + theme.fg("accent", target || responseId.slice(0, 8)),
				0,
				0,
			);
		},

		renderResult(result, { expanded }, theme) {
			const details = result.details as {
				error?: string;
				query?: string;
				url?: string;
				title?: string;
				resultCount?: number;
				contentLength?: number;
			};

			if (details?.error) {
				const extras: string[] = [];
				if (details.query) extras.push(`query: ${details.query}`);
				if (details.url) extras.push(`url: ${details.url}`);
				else if (details.title) extras.push(`resource: ${details.title}`);
				const plan = buildSearchErrorPlan({ error: details.error, extraLines: extras });
				if (plan) return renderSearchErrorPlan(plan, expanded, theme);
				return new Text(theme.fg("error", `Error: ${details.error}`), 0, 0);
			}

			let statusLine: string;
			if (details?.query) {
				statusLine =
					theme.fg("success", `"${details.query}"`) + theme.fg("muted", ` (${details.resultCount} results)`);
			} else {
				statusLine =
					theme.fg("success", details?.title || "Content") +
					theme.fg("muted", ` (${details?.contentLength ?? 0} chars)`);
			}

			if (!expanded) {
				return new Text(statusLine, 0, 0);
			}

			const textContent = result.content.find((c) => c.type === "text")?.text || "";
			const preview = textContent.length > 500 ? textContent.slice(0, 500) + "..." : textContent;
			return new Text(statusLine + "\n" + theme.fg("dim", preview), 0, 0);
		},
	});
}
