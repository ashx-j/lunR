import { readFileSync, statSync } from "node:fs";
import type { Credential, ImageContent, TextContent } from "@earendil-works/pi-ai";
import { literalConfigValue } from "./resolve-config-value.ts";

/**
 * Removes the values of lunR's saved logins (`auth.json` and the `subscriptions.json` key pool) from
 * text that tools and commands produce. `credential-files.ts` refuses the plain spellings of those
 * paths; this catches every other way a command prints the file (globs, `grep -r`, `tar`, `bash -c`,
 * a script). `AgentSession` applies it to each message as it enters history, so the session file and
 * every later provider request get the redacted text. It matches exact values only: encoded forms
 * (base64, hex, gzip), a value split across 2 results or cut by truncation stay as they are.
 * `ModelRuntime` owns one per process; docs/agents/permissions-and-memory.md lists what is covered.
 */

export const SAVED_LOGIN_MARKER = "[saved login removed by lunR]";

/** What replaces a message whose redaction threw, so it never enters history unchecked. */
export const SAVED_LOGIN_WITHHELD = "[lunR withheld this output: removing saved logins from it failed]";

/** Shorter strings could blank out ordinary output; real keys and tokens are far longer. */
export const MIN_SAVED_LOGIN_LENGTH = 16;

/** How often the credential files are checked for a change by another lunR process. */
const FILE_CHECK_INTERVAL_MS = 1000;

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

/**
 * Exact-value redaction for one process. The set is the in-memory stores' values plus the 2 files as
 * last read. A file is read on first use and again when its mtime or size changed, checked at most
 * once per `FILE_CHECK_INTERVAL_MS`; a failed read keeps the last good values and is retried at the
 * next check. One regex is rebuilt only when the set changes.
 */
export class SavedLoginRedactor {
	private readonly sources: readonly SavedLoginSource[];
	private readonly sourceValues: (readonly string[] | undefined)[];
	private readonly files: readonly string[];
	private readonly fileStamps = new Map<string, string>();
	private readonly fileValues = new Map<string, readonly string[]>();
	private nextFileCheck = 0;
	private pattern: RegExp | undefined;

	constructor(sources: readonly SavedLoginSource[], files: readonly string[] = []) {
		this.sources = sources;
		this.sourceValues = sources.map(() => undefined);
		this.files = files;
	}

	/** `text` with every saved-login value replaced by SAVED_LOGIN_MARKER; the same string when none occurs. */
	redactText(text: string): string {
		const pattern = this.currentPattern();
		if (!pattern) return text;
		pattern.lastIndex = 0;
		return pattern.test(text) ? text.replace(pattern, SAVED_LOGIN_MARKER) : text;
	}

	/** Text parts redacted, or undefined when no part changed. Image parts are not inspected. */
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
	 * A copy of `value` (tool or message details) with every string redacted, at any depth, or `value`
	 * itself when no string holds a saved value. Property names stay as they are. Copies keep their
	 * prototype, and a cycle in `value` becomes the same cycle in the copy.
	 */
	redactValue<T>(value: T): T {
		const pattern = this.currentPattern();
		if (!pattern || !this.containsValue(value, pattern, new WeakSet())) return value;
		// Same shape as `value`: cloneRedacted only swaps strings for strings.
		return this.cloneRedacted(value, new Map()) as T;
	}

	private containsValue(value: unknown, pattern: RegExp, seen: WeakSet<object>): boolean {
		if (typeof value === "string") {
			pattern.lastIndex = 0;
			return pattern.test(value);
		}
		if (value === null || typeof value !== "object" || seen.has(value)) return false;
		seen.add(value);
		for (const item of Array.isArray(value) ? value : Object.values(value)) {
			if (this.containsValue(item, pattern, seen)) return true;
		}
		return false;
	}

	private cloneRedacted(value: unknown, copies: Map<object, unknown>): unknown {
		if (typeof value === "string") return this.redactText(value);
		if (value === null || typeof value !== "object") return value;
		if (copies.has(value)) return copies.get(value);
		if (Array.isArray(value)) {
			const copy: unknown[] = [];
			copies.set(value, copy);
			for (const item of value) copy.push(this.cloneRedacted(item, copies));
			return copy;
		}
		const copy: Record<string, unknown> = {};
		Object.setPrototypeOf(copy, Object.getPrototypeOf(value));
		copies.set(value, copy);
		for (const [field, item] of Object.entries(value)) copy[field] = this.cloneRedacted(item, copies);
		return copy;
	}

	private currentPattern(): RegExp | undefined {
		let changed = false;
		if (this.files.length > 0) {
			const now = Date.now();
			if (now >= this.nextFileCheck) {
				this.nextFileCheck = now + FILE_CHECK_INTERVAL_MS;
				changed = this.checkFiles();
			}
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

	/** Rereads each file whose mtime or size changed. True when a file's values were replaced. */
	private checkFiles(): boolean {
		let changed = false;
		for (const file of this.files) {
			let stamp: string;
			try {
				const stat = statSync(file, { throwIfNoEntry: false });
				stamp = stat ? `${stat.mtimeMs}:${stat.size}` : "missing";
			} catch {
				continue;
			}
			if (stamp === this.fileStamps.get(file)) continue;
			const values = stamp === "missing" ? [] : readFileValues(file);
			// Keep the stamp unset after a failed read, so the next check reads the file again.
			if (!values) continue;
			this.fileStamps.set(file, stamp);
			this.fileValues.set(file, values);
			changed = true;
		}
		return changed;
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
			.map((value) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
		return new RegExp(escaped.join("|"), "g");
	}
}
