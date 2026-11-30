import type { AgentTool } from "@earendil-works/pi-agent-core";
import { constants } from "fs";
import { access as fsAccess, readFile as fsReadFile, writeFile as fsWriteFile } from "fs/promises";
import { type Static, Type } from "typebox";
import type { ToolDefinition } from "../extensions/types.ts";
import {
	applyEditsToNormalizedContent,
	detectLineEnding,
	type Edit,
	generateDiffString,
	generateUnifiedPatch,
	normalizeToLF,
	restoreLineEndings,
	stripBom,
} from "./edit-diff.ts";
import { withFileMutationQueue } from "./file-mutation-queue.ts";
import { resolveToCwd } from "./path-utils.ts";
import { wrapToolDefinition } from "./tool-definition-wrapper.ts";

const replaceEditSchema = Type.Object(
	{
		oldText: Type.String({
			description: "Exact text to replace. Unique in the original file, not overlapping other entries.",
		}),
		newText: Type.String({ description: "Replacement text." }),
	},
	{},
);

const editSchema = Type.Object(
	{
		path: Type.String({ description: "Path to the file to edit (relative or absolute)" }),
		oldText: Type.Optional(
			Type.String({ description: "One replacement: exact text to replace, unique in the file." }),
		),
		newText: Type.Optional(Type.String({ description: "One replacement: text that replaces oldText." })),
		edits: Type.Optional(
			Type.Array(replaceEditSchema, {
				description:
					"Several replacements in this file, each matched against the original file. Merge nearby changes into one entry.",
			}),
		),
	},
	{},
);

/** Edit arguments after `prepareEditArguments` folds the flat oldText/newText form into `edits`. */
export type EditToolInput = { path: string; edits: Edit[] };

export interface EditToolDetails {
	/** Display-oriented diff of the changes made */
	diff: string;
	/** Standard unified patch of the changes made */
	patch: string;
	/** Line number of the first change in the new file (for editor navigation) */
	firstChangedLine?: number;
}

/**
 * Pluggable operations for the edit tool.
 * Override these to delegate file editing to remote systems (for example SSH).
 */
export interface EditOperations {
	/** Read file contents as a Buffer */
	readFile: (absolutePath: string) => Promise<Buffer>;
	/** Write content to a file */
	writeFile: (absolutePath: string, content: string) => Promise<void>;
	/** Check if file is readable and writable (throw if not) */
	access: (absolutePath: string) => Promise<void>;
}

const defaultEditOperations: EditOperations = {
	readFile: (path) => fsReadFile(path),
	writeFile: (path, content) => fsWriteFile(path, content, "utf-8"),
	access: (path) => fsAccess(path, constants.R_OK | constants.W_OK),
};

export interface EditToolOptions {
	/** Custom operations for file editing. Default: local filesystem */
	operations?: EditOperations;
}

// Sent to the model in place of the schema validator's message, so every rejected call names the fix.
function invalidEditArguments(problem: string): Error {
	return new Error(
		`Invalid edit arguments: ${problem}. For one replacement, pass top-level strings: {"path": "...", "oldText": "...", "newText": "..."}`,
	);
}

function isEdit(value: unknown): value is Edit {
	return (
		typeof value === "object" &&
		value !== null &&
		"oldText" in value &&
		typeof value.oldText === "string" &&
		"newText" in value &&
		typeof value.newText === "string"
	);
}

/** Decodes the body of a JSON string literal whose control characters the model left unescaped. */
function decodeJsonStringBody(body: string): string | undefined {
	const escaped = body.replace(/\p{Cc}/gu, (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`);
	try {
		const value: unknown = JSON.parse(`"${escaped}"`);
		return typeof value === "string" ? value : undefined;
	} catch {
		return undefined;
	}
}

// Sonnet 5.5 mixes its XML parameter syntax into the edits JSON: `[{"oldText">A","newText":"B"}]`.
const XML_KEY_EDITS = /^\s*\[\s*\{\s*"oldText">([\s\S]*)"\s*,\s*"newText"\s*:\s*"([\s\S]*)"\s*\}\s*\]\s*$/;
const NEW_TEXT_KEY = /"\s*,\s*"newText"\s*:\s*"/g;
// Or it closes edits after the oldText value and sends newText at the top level, with edits
// `\n<parameter name="oldText">A` or `[{"oldText">A`. The value is raw text, as in an XML parameter.
const LEAKED_OLD_TEXT = /^\s*(?:<parameter name="oldText">|\[\{"oldText">)([\s\S]*)$/;

/**
 * Parses an `edits` string. Repairs run only on strings JSON.parse rejects, so they never change a
 * well-formed call, and only when the whole string fits one known malformed shape.
 */
function parseEditsString(raw: string): unknown {
	try {
		return JSON.parse(raw);
	} catch {
		const match = XML_KEY_EDITS.exec(raw);
		if (!match || raw.match(NEW_TEXT_KEY)?.length !== 1) return raw;
		const oldText = decodeJsonStringBody(match[1]);
		const newText = decodeJsonStringBody(match[2]);
		return oldText === undefined || newText === undefined ? raw : [{ oldText, newText }];
	}
}

/**
 * Folds the flat form (top-level oldText/newText) into `edits` and repairs the edits strings models
 * have sent. Runs before schema validation; it throws for anything the schema would reject, so the
 * model gets the fix in one line instead of a TypeBox path.
 */
function prepareEditArguments(input: unknown): EditToolInput {
	if (!input || typeof input !== "object") throw invalidEditArguments("expected an object");
	const args = input as Record<string, unknown>;
	if (typeof args.path !== "string") throw invalidEditArguments("path must be a string");

	let { oldText, edits } = args;
	const { newText } = args;
	if (typeof edits === "string") {
		const raw = edits;
		edits = parseEditsString(raw);
		const leaked =
			typeof edits === "string" && oldText === undefined && typeof newText === "string"
				? LEAKED_OLD_TEXT.exec(raw)
				: null;
		if (leaked) {
			oldText = leaked[1];
			edits = undefined;
		}
	}

	if (edits !== undefined && !Array.isArray(edits)) {
		throw invalidEditArguments("edits must be an array of {oldText, newText} objects");
	}
	const list: unknown[] = edits ? [...edits] : [];
	if (oldText !== undefined || newText !== undefined) {
		if (typeof oldText !== "string" || typeof newText !== "string") {
			throw invalidEditArguments("oldText and newText must both be strings");
		}
		list.push({ oldText, newText });
	}
	if (list.length === 0) throw invalidEditArguments("give oldText and newText, or a non-empty edits array");
	if (!list.every(isEdit)) throw invalidEditArguments("each edits entry needs string oldText and newText");
	return { path: args.path, edits: list };
}

function validateEditInput(input: Static<typeof editSchema>): EditToolInput {
	if (!Array.isArray(input.edits) || input.edits.length === 0) {
		throw new Error("Edit tool input is invalid. edits must contain at least one replacement.");
	}
	return { path: input.path, edits: input.edits };
}

export function createEditToolDefinition(
	cwd: string,
	options?: EditToolOptions,
): ToolDefinition<typeof editSchema, EditToolDetails | undefined> {
	const ops = options?.operations ?? defaultEditOperations;
	return {
		name: "edit",
		label: "edit",
		description:
			"Edit a single file using exact text replacement. Pass either oldText and newText for one replacement, or edits[] for several replacements in the same file, not both. Every oldText must match a unique, non-overlapping region of the original file. If two changes affect the same block or nearby lines, merge them into one edit. Do not include large unchanged regions just to connect distant changes.",
		promptSnippet:
			"Make precise file edits with exact text replacement, including multiple disjoint edits in one call",
		promptGuidelines: [
			"Use edit for precise changes (oldText must match exactly). Use top-level oldText/newText for one replacement, edits[] for several",
			"When changing multiple separate locations in one file, use one edit call with multiple entries in edits[] instead of multiple edit calls",
			"Each edits[].oldText is matched against the original file, not after earlier edits are applied. Do not emit overlapping or nested edits. Merge nearby changes into one edit.",
			"Keep edits[].oldText as small as possible while still being unique in the file. Do not pad with large unchanged regions.",
		],
		parameters: editSchema,
		prepareArguments: prepareEditArguments,
		async execute(_toolCallId, input, signal?: AbortSignal, _onUpdate?, _ctx?) {
			const { path, edits } = validateEditInput(input);
			const absolutePath = resolveToCwd(path, cwd);

			return withFileMutationQueue(absolutePath, async () => {
				// Do not reject from an abort event listener here: that would release the
				// mutation queue while an in-flight filesystem operation may still finish.
				// Checking signal.aborted after each await observes the same aborts while
				// keeping the queue locked until the current operation has settled.
				const throwIfAborted = (): void => {
					if (signal?.aborted) throw new Error("Operation aborted");
				};

				throwIfAborted();

				// Check if file exists.
				try {
					await ops.access(absolutePath);
				} catch (error: unknown) {
					throwIfAborted();
					const errorMessage =
						error instanceof Error && "code" in error ? `Error code: ${error.code}` : String(error);
					throw new Error(`Could not edit file: ${path}. ${errorMessage}.`);
				}
				throwIfAborted();

				// Read the file.
				const buffer = await ops.readFile(absolutePath);
				const rawContent = buffer.toString("utf-8");
				throwIfAborted();

				// Strip BOM before matching. The model will not include an invisible BOM in oldText.
				const { bom, text: content } = stripBom(rawContent);
				const originalEnding = detectLineEnding(content);
				const normalizedContent = normalizeToLF(content);
				const { baseContent, newContent } = applyEditsToNormalizedContent(normalizedContent, edits, path);
				throwIfAborted();

				const finalContent = bom + restoreLineEndings(newContent, originalEnding);
				await ops.writeFile(absolutePath, finalContent);
				throwIfAborted();

				const diffResult = generateDiffString(baseContent, newContent);
				const patch = generateUnifiedPatch(path, baseContent, newContent);
				return {
					content: [
						{
							type: "text",
							text: `Successfully replaced ${edits.length} block(s) in ${path}.`,
						},
					],
					details: { diff: diffResult.diff, patch, firstChangedLine: diffResult.firstChangedLine },
				};
			});
		},
	};
}

export function createEditTool(cwd: string, options?: EditToolOptions): AgentTool<typeof editSchema> {
	return wrapToolDefinition(createEditToolDefinition(cwd, options));
}
