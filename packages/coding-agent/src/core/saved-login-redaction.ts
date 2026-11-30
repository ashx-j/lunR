import { type FSWatcher, readFileSync, watch } from "node:fs";
import { basename, dirname } from "node:path";
import type { ImageContent, TextContent } from "@earendil-works/pi-ai";

/**
 * Removes the values of lunR's saved logins (`auth.json` and the `subscriptions.json` key pool) from
 * text that tools and commands produce, before it is stored in the session or sent to a provider.
 * `credential-files.ts` refuses the plain spellings of those paths; this catches every other way a
 * command prints the file (globs, `grep -r`, `tar`, `bash -c`, a script). It matches exact values
 * only, so encoded forms (base64, hex, gzip) and a value split across 2 results stay as they are.
 * `ModelRuntime` owns one per process; see docs/agents/permissions-and-memory.md for the paths.
 */

export const SAVED_LOGIN_MARKER = "[saved login removed by lunR]";

/** Shorter strings could blank out ordinary output; real keys and tokens are far longer. */
export const MIN_SAVED_LOGIN_LENGTH = 16;

// Field names that hold a credential: `key` (API keys, pool keys), `access`, `refresh`, and token or
// secret fields of OAuth records and provider env. Other fields (ids, paths, model routes) stay out.
const SECRET_FIELD = /key|token|secret|access|refresh|password/i;

/** A store of saved logins. `savedLoginValues` returns the same array until its data changes. */
export interface SavedLoginSource {
	savedLoginValues(): readonly string[];
}

const valuesByData = new WeakMap<object, readonly string[]>();

/**
 * The credential strings in parsed `auth.json` or `subscriptions.json` data, memoized by the data
 * object, which both stores replace on every change. A value starting with `!` or holding `$` is a
 * command or environment reference that lunR resolves at request time, not the secret itself.
 */
export function savedLoginValuesOf(data: object): readonly string[] {
	let values = valuesByData.get(data);
	if (!values) {
		const found = new Set<string>();
		collectValues(data, found, 0);
		values = [...found];
		valuesByData.set(data, values);
	}
	return values;
}

function collectValues(value: unknown, found: Set<string>, depth: number): void {
	if (depth > 6 || value === null || typeof value !== "object") return;
	for (const [field, item] of Object.entries(value)) {
		if (typeof item === "string") {
			if (SECRET_FIELD.test(field) && !item.startsWith("!") && !item.includes("$")) found.add(item);
		} else {
			collectValues(item, found, depth + 1);
		}
	}
}

/** Parsed values of a saved-login file, [] when it is missing, undefined when it can't be read whole. */
function readFileValues(path: string): readonly string[] | undefined {
	let text: string;
	try {
		text = readFileSync(path, "utf8");
	} catch (error) {
		return error instanceof Error && "code" in error && error.code === "ENOENT" ? [] : undefined;
	}
	try {
		const data: unknown = JSON.parse(text);
		return data !== null && typeof data === "object" ? savedLoginValuesOf(data) : [];
	} catch {
		// A writer on Windows replaces the file in place, so a read can catch it half written.
		return undefined;
	}
}

type ToolContent = TextContent | ImageContent;

/**
 * Exact-value redaction for one process. The set is the in-memory stores' values plus the files as
 * another lunR process last wrote them, read once on first use and again when a directory watch sees
 * the file change. One regex is rebuilt only when the set changes; with no saved logins `redactText`
 * returns its input after an identity check per source.
 */
export class SavedLoginRedactor {
	private readonly sources: readonly SavedLoginSource[];
	private readonly sourceValues: (readonly string[] | undefined)[];
	private readonly fileValues = new Map<string, readonly string[]>();
	private readonly dirtyFiles: Set<string>;
	private readonly watchers: FSWatcher[] = [];
	private pattern: RegExp | undefined;

	constructor(sources: readonly SavedLoginSource[], files: readonly string[] = []) {
		this.sources = sources;
		this.sourceValues = sources.map(() => undefined);
		this.dirtyFiles = new Set(files);
		for (const dir of new Set(files.map((file) => dirname(file)))) this.watchDir(dir, files);
	}

	/** Stops watching the files. The redactor keeps working from the in-memory stores. */
	close(): void {
		for (const watcher of this.watchers) watcher.close();
		this.watchers.length = 0;
	}

	/** `text` with every saved-login value replaced by SAVED_LOGIN_MARKER; the same string when none occurs. */
	redactText(text: string): string {
		const pattern = this.currentPattern();
		if (!pattern) return text;
		pattern.lastIndex = 0;
		return pattern.test(text) ? text.replace(pattern, SAVED_LOGIN_MARKER) : text;
	}

	/** Text parts redacted, or undefined when no part changed. Image parts pass through. */
	redactContent(content: readonly ToolContent[]): ToolContent[] | undefined {
		if (!this.currentPattern()) return undefined;
		let changed: ToolContent[] | undefined;
		for (const [index, part] of content.entries()) {
			if (part.type !== "text") continue;
			const text = this.redactText(part.text);
			if (text === part.text) continue;
			changed ??= [...content];
			changed[index] = { ...part, text };
		}
		return changed;
	}

	/** Message content (a string or parts) with saved-login values replaced; `content` itself when none occurs. */
	redactMessageContent(content: string | ToolContent[]): string | ToolContent[] {
		return typeof content === "string" ? this.redactText(content) : (this.redactContent(content) ?? content);
	}

	/**
	 * A copy of JSON-like `value` (tool or message details) with redacted strings, or `value` itself
	 * when nothing changed. The copy has the same shape, only some strings differ.
	 */
	redactValue<T>(value: T): T {
		if (!this.currentPattern()) return value;
		const redacted = this.redactNested(value, 0);
		// Same shape as `value`: redactNested only swaps strings for strings.
		return redacted === value ? value : (redacted as T);
	}

	private redactNested(value: unknown, depth: number): unknown {
		if (typeof value === "string") return this.redactText(value);
		if (depth > 8 || value === null || typeof value !== "object") return value;
		if (Array.isArray(value)) {
			let copy: unknown[] | undefined;
			for (const [index, item] of value.entries()) {
				const next = this.redactNested(item, depth + 1);
				if (next === item) continue;
				copy ??= [...value];
				copy[index] = next;
			}
			return copy ?? value;
		}
		// Class instances (a Date, a Map) are not session JSON text; plain records are.
		if (Object.getPrototypeOf(value) !== Object.prototype) return value;
		let copy: Record<string, unknown> | undefined;
		for (const [field, item] of Object.entries(value)) {
			const next = this.redactNested(item, depth + 1);
			if (next === item) continue;
			copy ??= { ...value };
			copy[field] = next;
		}
		return copy ?? value;
	}

	private currentPattern(): RegExp | undefined {
		let changed = false;
		if (this.dirtyFiles.size > 0) {
			for (const file of this.dirtyFiles) {
				const values = readFileValues(file);
				if (values) this.fileValues.set(file, values);
			}
			this.dirtyFiles.clear();
			changed = true;
		}
		for (const [index, source] of this.sources.entries()) {
			const values = source.savedLoginValues();
			if (values === this.sourceValues[index]) continue;
			this.sourceValues[index] = values;
			changed = true;
		}
		if (changed) this.pattern = this.buildPattern();
		return this.pattern;
	}

	private buildPattern(): RegExp | undefined {
		const values = new Set<string>();
		for (const list of [...this.sourceValues, ...this.fileValues.values()]) {
			for (const value of list ?? []) if (value.length >= MIN_SAVED_LOGIN_LENGTH) values.add(value);
		}
		if (values.size === 0) return undefined;
		// Longest first, so a value that contains another is replaced whole.
		const escaped = [...values]
			.sort((a, b) => b.length - a.length)
			.map((v) => v.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
		return new RegExp(escaped.join("|"), "g");
	}

	private watchDir(dir: string, files: readonly string[]): void {
		const byName = new Map(files.filter((file) => dirname(file) === dir).map((file) => [basename(file), file]));
		try {
			const watcher = watch(dir, { persistent: false }, (_event, name) => {
				// Some platforms report no name; then any of this directory's files may have changed.
				const file = name ? byName.get(name.toString()) : undefined;
				if (file) this.dirtyFiles.add(file);
				else if (!name) for (const each of byName.values()) this.dirtyFiles.add(each);
			});
			watcher.on("error", () => watcher.close());
			this.watchers.push(watcher);
		} catch {
			// A missing profile directory has no file to change yet; the in-memory stores still apply.
		}
	}
}
