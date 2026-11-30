import { readFileSync, statSync } from "node:fs";
import type { Credential, ImageContent, TextContent } from "@earendil-works/pi-ai";
import { literalConfigValue } from "./resolve-config-value.ts";

/**
 * Removes the values of lunR's saved logins (`auth.json` and the `subscriptions.json` key pool) from
 * text that tools and commands produce. `credential-files.ts` refuses the plain spellings of those
 * paths; this catches every other way a command prints the file (globs, `grep -r`, `tar`, `bash -c`,
 * a script). Two filters, one set of values:
 * - `redactContent`/`redactText`: the text of messages a provider request is built from. `AgentSession`
 *   applies it to tool results, custom messages and `!` output as they enter history, and
 *   `SessionManager` to compaction and branch summaries as they are stored.
 * - `redactSessionLine`: every JSONL line `SessionManager` writes, whatever its entry type or shape.
 * It matches exact values only. docs/agents/permissions-and-memory.md lists what is covered.
 */

export const SAVED_LOGIN_MARKER = "[saved login removed by lunR]";

/** What replaces a message whose redaction threw, so it never enters history unchecked. */
export const SAVED_LOGIN_WITHHELD = "[lunR withheld this output: removing saved logins from it failed]";

/** Shorter strings could blank out ordinary output; real keys and tokens are far longer. */
export const MIN_SAVED_LOGIN_LENGTH = 16;

/** A store of saved logins. `savedLoginValues` returns the same array until its data changes. */
export interface SavedLoginSource {
	savedLoginValues(): readonly string[];
}

/** A subscription pool as `subscriptions.json` stores it: per provider, the keys of the pool. */
type PoolData = Readonly<Record<string, { readonly keys: readonly { readonly key: string }[] }>>;

const valuesByData = new WeakMap<object, readonly string[]>();

function memoized(data: object, collect: (add: (value: unknown) => void) => void): readonly string[] {
	let values = valuesByData.get(data);
	if (!values) {
		const found = new Set<string>();
		collect((value) => {
			if (typeof value === "string") found.add(value);
		});
		values = [...found];
		valuesByData.set(data, values);
	}
	return values;
}

/**
 * An API key as stored and as lunR sends it, when it is a literal. A `!command` or `$VAR` reference
 * is resolved only at request time, so the stored text is not the secret.
 */
function addApiKey(add: (value: unknown) => void, key: unknown): void {
	if (typeof key !== "string") return;
	const literal = literalConfigValue(key);
	if (literal === undefined) return;
	add(key);
	add(literal);
}

/** API keys and OAuth access and refresh tokens in `auth.json` data. Claude subscription records hold none. */
export function authValuesOf(data: Readonly<Record<string, Credential>>): readonly string[] {
	return memoized(data, (add) => {
		for (const credential of Object.values(data)) {
			if (credential.type === "api_key") addApiKey(add, credential.key);
			else if (credential.type === "oauth") {
				add(credential.access);
				add(credential.refresh);
			}
		}
	});
}

/** The pool keys in `subscriptions.json` data. lunR mirrors the active one into `auth.json` as an API key. */
export function poolValuesOf(data: PoolData): readonly string[] {
	return memoized(data, (add) => {
		for (const pool of Object.values(data)) for (const entry of pool.keys) addApiKey(add, entry.key);
	});
}

/** Either file's parsed JSON: each provider entry is a credential record or a pool. */
function fileValuesOf(json: unknown): readonly string[] {
	if (json === null || typeof json !== "object") return [];
	return memoized(json, (add) => {
		for (const entry of Object.values(json)) {
			if (entry === null || typeof entry !== "object") continue;
			if ("type" in entry && entry.type === "api_key" && "key" in entry) addApiKey(add, entry.key);
			if ("type" in entry && entry.type === "oauth") {
				if ("access" in entry) add(entry.access);
				if ("refresh" in entry) add(entry.refresh);
			}
			if ("keys" in entry && Array.isArray(entry.keys)) {
				for (const item of entry.keys) {
					if (item !== null && typeof item === "object" && "key" in item) addApiKey(add, item.key);
				}
			}
		}
	});
}

/** A file's values, [] when it is missing, undefined when it could not be read whole. */
function readFileValues(path: string): readonly string[] | undefined {
	let text: string;
	try {
		text = readFileSync(path, "utf8");
	} catch (error) {
		return error instanceof Error && "code" in error && error.code === "ENOENT" ? [] : undefined;
	}
	try {
		return fileValuesOf(JSON.parse(text));
	} catch {
		// A writer on Windows replaces the file in place, so a read can catch it half written.
		return undefined;
	}
}

type ToolContent = TextContent | ImageContent;

/** JSON escapes quotes, backslashes and control characters, so a JSONL line holds a value in this form. */
const jsonEscaped = (value: string): string => JSON.stringify(value).slice(1, -1);

const escapeRegExp = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** One alternation, longest first so a value that contains another is replaced whole. */
function alternation(values: Iterable<string>): RegExp | undefined {
	const list = [...new Set(values)].sort((a, b) => b.length - a.length);
	return list.length > 0 ? new RegExp(list.map(escapeRegExp).join("|"), "g") : undefined;
}

/**
 * Exact-value redaction for one process. The set is the values of the in-memory stores that have no
 * file, plus `auth.json` and `subscriptions.json` as last read. Every filter call compares each file's
 * inode, mtime, ctime and size with the last good read (2 `stat` calls, about 4 µs) and rereads a changed
 * file; a failed read keeps the last good values and is retried at the next call. The 2 patterns are
 * rebuilt only when the set of values changed.
 */
export class SavedLoginRedactor {
	private readonly sources: readonly SavedLoginSource[];
	private readonly files: readonly string[];
	private readonly fileStamps = new Map<string, string>();
	private readonly fileValues = new Map<string, readonly string[]>();
	private sourceValues: (readonly string[] | undefined)[];
	private valueKey = "";
	private textPattern: RegExp | undefined;
	private linePattern: RegExp | undefined;

	constructor(sources: readonly SavedLoginSource[], files: readonly string[] = []) {
		this.sources = sources;
		this.sourceValues = sources.map(() => undefined);
		this.files = files;
	}

	/** `text` with every saved-login value replaced by SAVED_LOGIN_MARKER; the same string when none occurs. */
	redactText(text: string): string {
		this.refresh();
		return this.textPattern ? replaceAll(text, this.textPattern) : text;
	}

	/**
	 * Text parts redacted, or undefined when nothing changed. Providers and summaries join a message's
	 * text parts with "" or "\n", so a value split across adjacent parts is found in either join and
	 * those parts are merged into 1 before the replacement. Image parts are not inspected.
	 */
	redactContent(content: readonly ToolContent[]): ToolContent[] | undefined {
		this.refresh();
		const pattern = this.textPattern;
		if (!pattern) return undefined;
		let parts: ToolContent[] = [...content];
		let changed = false;
		for (const separator of ["", "\n"]) {
			const merged = mergeSplitValues(parts, pattern, separator);
			if (!merged) continue;
			parts = merged;
			changed = true;
		}
		for (const [index, part] of parts.entries()) {
			if (part.type !== "text") continue;
			const text = replaceAll(part.text, pattern);
			if (text === part.text) continue;
			parts[index] = { ...part, text };
			changed = true;
		}
		return changed ? parts : undefined;
	}

	/** Message content (a string or parts) with saved-login values replaced; `content` itself when none occurs. */
	redactMessageContent(content: string | ToolContent[]): string | ToolContent[] {
		return typeof content === "string" ? this.redactText(content) : (this.redactContent(content) ?? content);
	}

	/**
	 * A serialized JSONL line with every saved value replaced, in its JSON-escaped form (the raw text
	 * for values without quotes, backslashes or control characters). The marker needs no escaping, so
	 * the line stays valid JSON.
	 */
	redactSessionLine(line: string): string {
		this.refresh();
		return this.linePattern ? replaceOutsideEscapes(line, this.linePattern) : line;
	}

	private refresh(): void {
		let changed = this.checkFiles();
		for (const [index, source] of this.sources.entries()) {
			const values = source.savedLoginValues();
			if (values === this.sourceValues[index]) continue;
			this.sourceValues[index] = values;
			changed = true;
		}
		if (!changed) return;
		const values = new Set<string>();
		for (const list of [...this.sourceValues, ...this.fileValues.values()]) {
			for (const value of list ?? []) {
				// A value inside the marker would come back with every replacement.
				if (value.length >= MIN_SAVED_LOGIN_LENGTH && !SAVED_LOGIN_MARKER.includes(value)) values.add(value);
			}
		}
		const key = [...values].sort().join("\0");
		if (key === this.valueKey) return;
		this.valueKey = key;
		this.textPattern = alternation(values);
		this.linePattern = alternation([...values].map(jsonEscaped));
	}

	/**
	 * Rereads each file whose inode, mtime, ctime or size changed (a rename onto it changes the inode).
	 * True when a file's values were replaced.
	 */
	private checkFiles(): boolean {
		let changed = false;
		for (const file of this.files) {
			let stamp: string;
			try {
				const stat = statSync(file, { throwIfNoEntry: false });
				stamp = stat ? `${stat.ino}:${stat.mtimeMs}:${stat.ctimeMs}:${stat.size}` : "missing";
			} catch {
				continue;
			}
			if (stamp === this.fileStamps.get(file)) continue;
			const values = stamp === "missing" ? [] : readFileValues(file);
			// Keep the stamp unset after a failed read, so the next call reads the file again.
			if (!values) continue;
			this.fileStamps.set(file, stamp);
			this.fileValues.set(file, values);
			changed = true;
		}
		return changed;
	}
}

function replaceAll(text: string, pattern: RegExp): string {
	pattern.lastIndex = 0;
	return pattern.test(text) ? text.replace(pattern, SAVED_LOGIN_MARKER) : text;
}

/**
 * `replaceAll` for a serialized JSON line. A match after an odd number of backslashes starts inside an
 * escape (`\n` followed by the rest of a value that starts with `n`), so it is not the value, and
 * replacing it would leave a lone backslash and a line that no longer parses.
 */
function replaceOutsideEscapes(line: string, pattern: RegExp): string {
	pattern.lastIndex = 0;
	if (!pattern.test(line)) return line;
	return line.replace(pattern, (match: string, offset: number) => {
		let backslashes = 0;
		while (line[offset - backslashes - 1] === "\\") backslashes++;
		return backslashes % 2 === 0 ? SAVED_LOGIN_MARKER : match;
	});
}

/**
 * `parts` with each run of adjacent text parts that a match crosses when joined by `separator` merged
 * into 1 text part (joined the same way), or undefined when no match crosses a part boundary.
 */
function mergeSplitValues(
	parts: readonly ToolContent[],
	pattern: RegExp,
	separator: string,
): ToolContent[] | undefined {
	const textIndexes = parts.flatMap((part, index) => (part.type === "text" ? [index] : []));
	if (textIndexes.length < 2) return undefined;
	const starts: number[] = [];
	let joined = "";
	for (const [position, index] of textIndexes.entries()) {
		const part = parts[index];
		if (position > 0) joined += separator;
		starts.push(joined.length);
		joined += part?.type === "text" ? part.text : "";
	}
	const partAt = (offset: number): number => {
		let position = 0;
		while (position + 1 < starts.length && (starts[position + 1] ?? Infinity) <= offset) position++;
		return position;
	};
	// Runs of positions in textIndexes, [first, last], that a match spans.
	const runs: [number, number][] = [];
	for (const match of joined.matchAll(pattern)) {
		const first = partAt(match.index);
		const last = partAt(match.index + match[0].length - 1);
		if (first === last) continue;
		const previous = runs[runs.length - 1];
		if (previous && first <= previous[1]) previous[1] = Math.max(previous[1], last);
		else runs.push([first, last]);
	}
	if (runs.length === 0) return undefined;
	const merged: ToolContent[] = [];
	const dropped = new Set<number>();
	const replacements = new Map<number, ToolContent>();
	for (const [first, last] of runs) {
		const indexes = textIndexes.slice(first, last + 1);
		const text = indexes
			.map((index) => {
				const part = parts[index];
				return part?.type === "text" ? part.text : "";
			})
			.join(separator);
		const head = parts[indexes[0] ?? 0];
		if (head?.type === "text") replacements.set(indexes[0] ?? 0, { ...head, text });
		for (const index of indexes.slice(1)) dropped.add(index);
	}
	for (const [index, part] of parts.entries()) {
		if (dropped.has(index)) continue;
		merged.push(replacements.get(index) ?? part);
	}
	return merged;
}
