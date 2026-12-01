import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { validateToolArguments } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import builtInToolRenderer from "../examples/extensions/built-in-tool-renderer.ts";
import minimalMode from "../examples/extensions/minimal-mode.ts";
import type { ExtensionAPI, ExtensionContext, ToolDefinition } from "../src/core/extensions/types.ts";
import { createEditToolDefinition } from "../src/core/tools/edit.ts";

const tempDirs: string[] = [];

async function createTempDir(): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), "pi-edit-input-"));
	tempDirs.push(dir);
	return dir;
}

afterEach(async () => {
	await Promise.all(tempDirs.splice(0, tempDirs.length).map((dir) => rm(dir, { recursive: true, force: true })));
});

const definition = createEditToolDefinition(process.cwd());
const prepare = (args: unknown) => definition.prepareArguments!(args);
const FLAT_FORM_HINT =
	'For one replacement, send top-level strings: {"path": "...", "oldText": "...", "newText": "..."}';

/** What the agent loop does with a call: prepare, validate, execute. */
async function runEdit(tool: ToolDefinition, cwd: string, args: Record<string, unknown>) {
	const prepared = tool.prepareArguments ? tool.prepareArguments(args) : args;
	const validated = validateToolArguments(tool, { type: "toolCall", id: "t", name: "edit", arguments: prepared });
	return tool.execute("tool-1", validated, undefined, undefined, { cwd } as ExtensionContext);
}

describe("edit tool arguments", () => {
	it("advertises the flat form next to edits[], with only path required", () => {
		expect(Object.keys(definition.parameters.properties)).toEqual(["path", "oldText", "newText", "edits"]);
		expect(definition.parameters.required).toEqual(["path"]);
	});

	it("folds the flat form into edits", () => {
		expect(prepare({ path: "file.txt", oldText: "before", newText: "after" })).toEqual({
			path: "file.txt",
			edits: [{ oldText: "before", newText: "after" }],
		});
	});

	it("passes an edits[] call through unchanged, so coercions and extra fields reach hooks as before", () => {
		const input = { path: "file.txt", edits: [{ oldText: 1, newText: true }], note: "kept" };
		expect(prepare(input)).toBe(input);
		expect(validateToolArguments(definition, { type: "toolCall", id: "t", name: "edit", arguments: input })).toEqual({
			path: "file.txt",
			edits: [{ oldText: "1", newText: "true" }],
			note: "kept",
		});
	});

	it("parses edits from a JSON string", () => {
		expect(prepare({ path: "file.txt", edits: JSON.stringify([{ oldText: "a", newText: "b" }]) })).toEqual({
			path: "file.txt",
			edits: [{ oldText: "a", newText: "b" }],
		});
	});

	it("rejects a call that sends both forms", () => {
		expect(() =>
			prepare({ path: "file.txt", edits: [{ oldText: "a", newText: "b" }], oldText: "c", newText: "d" }),
		).toThrow("send oldText and newText, or edits, not both");
	});

	it("keeps the validator's error and appends the flat form", () => {
		const args = { path: "file.txt", edits: [{ oldText: "a", newText: "b" }, { oldText: "c" }] };
		let message = "";
		try {
			prepare(args);
		} catch (error) {
			message = error instanceof Error ? error.message : "";
		}
		expect(message).toContain('Validation failed for tool "edit":');
		expect(message).toContain("edits.1");
		expect(message).toContain("newText");
		expect(message).toContain(`Received arguments:\n${JSON.stringify(args, null, 2)}`);
		expect(message.endsWith(FLAT_FORM_HINT)).toBe(true);
	});

	it("rejects a malformed edits string and a half or missing flat form", () => {
		for (const args of [
			{ path: "file.txt", edits: '[{"oldText">a","newText":"b"}]' },
			{ path: "file.txt", oldText: "a" },
			{ path: "file.txt" },
		]) {
			expect(() => prepare(args)).toThrow(FLAT_FORM_HINT);
		}
	});

	it("executes a flat call", async () => {
		const dir = await createTempDir();
		await writeFile(join(dir, "flat.txt"), "before\n", "utf8");
		const result = await runEdit(createEditToolDefinition(dir), dir, {
			path: "flat.txt",
			oldText: "before",
			newText: "after",
		});
		expect(result.content).toEqual([{ type: "text", text: "Successfully replaced 1 block(s) in flat.txt." }]);
		expect(await readFile(join(dir, "flat.txt"), "utf8")).toBe("after\n");
	});
});

describe("example extensions that wrap edit", () => {
	for (const [name, extension] of [
		["built-in-tool-renderer", builtInToolRenderer],
		["minimal-mode", minimalMode],
	] as const) {
		it(`${name} executes a flat call`, async () => {
			const tools = new Map<string, ToolDefinition>();
			extension({ registerTool: (tool: ToolDefinition) => tools.set(tool.name, tool) } as unknown as ExtensionAPI);
			const dir = await createTempDir();
			const path = join(dir, "flat.txt");
			await writeFile(path, "before\n", "utf8");

			await runEdit(tools.get("edit")!, dir, { path, oldText: "before", newText: "after" });
			expect(await readFile(path, "utf8")).toBe("after\n");
		});
	}
});
