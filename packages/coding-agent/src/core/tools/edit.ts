import type { AgentTool } from "@earendil-works/pi-agent-core";
import { validateToolArguments } from "@earendil-works/pi-ai";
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

// The tool description carries the matching rules, so the properties stay short: each one costs
// first-request tokens on every session.
const replaceEditSchema = Type.Object({ oldText: Type.String(), newText: Type.String() });

const editSchema = Type.Object(
	{
		path: Type.String({ description: "Path to the file to edit (relative or absolute)" }),
		oldText: Type.Optional(Type.String({ description: "Exact text to replace (one replacement)" })),
		newText: Type.Optional(Type.String({ description: "Replacement for oldText" })),
		edits: Type.Optional(
			Type.Array(replaceEditSchema, { description: "Several replacements, each matched against the original file" }),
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

const FLAT_FORM_HINT =
	'For one replacement, send top-level strings: {"path": "...", "oldText": "...", "newText": "..."}';

function invalidEditArguments(problem: string, args: unknown): Error {
	return new Error(
		`Validation failed for tool "edit":\n  - ${problem}\n\nReceived arguments:\n${JSON.stringify(args, null, 2)}\n\n${FLAT_FORM_HINT}`,
	);
}

/**
 * Folds the flat form (top-level oldText/newText) into `edits`. Any other call is returned as it came,
 * so the agent loop's validation, its coercions and extra fields reach hooks exactly as before. This
 * runs that validation once first only to add the flat form to its error, which the model reads.
 */
function prepareEditArguments(input: unknown): Static<typeof editSchema> {
	// Untyped model input: the validator below checks it.
	const args = input as Record<string, unknown>;

	// Some models (Opus 4.6, GLM-5.1) send edits as a JSON string instead of an array
	if (args && typeof args === "object" && typeof args.edits === "string") {
		try {
			const parsed = JSON.parse(args.edits);
			if (Array.isArray(parsed)) args.edits = parsed;
		} catch {
			// Not JSON: leave the string so schema validation reports the bad edits argument.
		}
	}

	let valid: Static<typeof editSchema>;
	try {
		valid = validateToolArguments(
			{ name: "edit", description: "", parameters: editSchema },
			{ type: "toolCall", id: "", name: "edit", arguments: args },
		);
	} catch (error) {
		throw new Error(`${error instanceof Error ? error.message : String(error)}\n\n${FLAT_FORM_HINT}`);
	}

	const { oldText, newText, edits, ...rest } = valid;
	if (oldText === undefined && newText === undefined) {
		if (edits === undefined) throw invalidEditArguments("send oldText and newText, or edits", args);
		return args as Static<typeof editSchema>;
	}
	if (edits !== undefined) throw invalidEditArguments("send oldText and newText, or edits, not both", args);
	if (oldText === undefined || newText === undefined) {
		throw invalidEditArguments("send oldText and newText together", args);
	}
	return { ...rest, edits: [{ oldText, newText }] };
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
			"Use edit for precise changes (edits[].oldText must match exactly)",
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
