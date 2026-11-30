import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ExtensionContext } from "../src/core/extensions/types.ts";
import { createEditToolDefinition } from "../src/core/tools/edit.ts";
import { createWriteToolDefinition } from "../src/core/tools/write.ts";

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
	'For one replacement, pass top-level strings: {"path": "...", "oldText": "...", "newText": "..."}';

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

	it("keeps edits[] calls unchanged", () => {
		const input = { path: "file.txt", edits: [{ oldText: "a", newText: "b" }] };
		expect(prepare(input)).toEqual(input);
	});

	it("appends a flat replacement sent together with edits[]", () => {
		expect(
			prepare({ path: "file.txt", edits: [{ oldText: "a", newText: "b" }], oldText: "c", newText: "d" }),
		).toEqual({
			path: "file.txt",
			edits: [
				{ oldText: "a", newText: "b" },
				{ oldText: "c", newText: "d" },
			],
		});
	});

	it("parses edits from a JSON string without rewriting its values", () => {
		const edits = [{ oldText: 'a">b', newText: "c" }];
		expect(prepare({ path: "file.txt", edits: JSON.stringify(edits) })).toEqual({ path: "file.txt", edits });
	});

	it("rejects malformed calls with the flat form as the fix", () => {
		for (const args of [
			null,
			{ path: "file.txt" },
			{ path: "file.txt", edits: "not json" },
			{ path: "file.txt", edits: [] },
			{ path: "file.txt", edits: ["a"] },
			{ path: "file.txt", oldText: "a" },
		]) {
			expect(() => prepare(args)).toThrow(FLAT_FORM_HINT);
		}
	});

	it("prepared flat args execute", async () => {
		const dir = await createTempDir();
		await writeFile(join(dir, "flat.txt"), "before\n", "utf8");
		const tool = createEditToolDefinition(dir);
		const prepared = tool.prepareArguments!({ path: "flat.txt", oldText: "before", newText: "after" });

		const result = await tool.execute("tool-1", prepared, undefined, undefined, {} as ExtensionContext);
		expect(result.content).toEqual([{ type: "text", text: "Successfully replaced 1 block(s) in flat.txt." }]);
		expect(await readFile(join(dir, "flat.txt"), "utf8")).toBe("after\n");
	});
});

// Exact `edits` strings Sonnet 5.5 sent in the 2026-11-30 benchmark.
describe("edit tool repairs", () => {
	it('repairs `"oldText">` in place of `"oldText":"` with raw tabs', () => {
		expect(
			prepare({
				path: "src/money.js",
				edits: '[{"oldText">\treturn Math.floor(cents * rate);","newText":"\tconst x = cents * rate;\\n\treturn Math.sign(x) * Math.round(Math.abs(x));"}]',
			}),
		).toEqual({
			path: "src/money.js",
			edits: [
				{
					oldText: "\treturn Math.floor(cents * rate);",
					newText: "\tconst x = cents * rate;\n\treturn Math.sign(x) * Math.round(Math.abs(x));",
				},
			],
		});
	});

	it("repairs a leaked <parameter> oldText with newText at the top level", () => {
		expect(
			prepare({
				path: "README.md",
				edits: '\n<parameter name="oldText">Formats: INI (`src/ini.js`). Planned: .env (spec in `docs/env-spec.md`).',
				newText: "Formats: INI (`src/ini.js`), .env (`src/env.js`, spec in `docs/env-spec.md`).",
			}),
		).toEqual({
			path: "README.md",
			edits: [
				{
					oldText: "Formats: INI (`src/ini.js`). Planned: .env (spec in `docs/env-spec.md`).",
					newText: "Formats: INI (`src/ini.js`), .env (`src/env.js`, spec in `docs/env-spec.md`).",
				},
			],
		});
	});

	it('repairs a leaked `[{"oldText">` value with newText at the top level', () => {
		const oldText =
			'// String helpers shared across inkpress.\n\nconst COMBINING = /[̀-ͯ]/g;\n\n/**\n * Turn arbitrary text into a URL slug: lowercase ASCII letters and digits,\n * words joined by `separator`, at most `maxLength` characters (never ending\n * in a separator).\n */\nexport function slugify(text, { separator = "-", maxLength = 80 } = {}) {\n\tconst words = String(text)\n\t\t.normalize("NFKD")\n\t\t.replace(COMBINING, "")\n\t\t.toLowerCase()\n\t\t.replace(/&/g, " and ")\n\t\t.split(/[^a-z0-9]+/)\n\t\t.filter(Boolean);\n\tlet slug = words.join(separator);\n\tif (slug.length > maxLength) {\n\t\tslug = slug.slice(0, maxLength);\n\t\twhile (slug.endsWith(separator)) slug = slug.slice(0, -separator.length);\n\t}\n\treturn slug;\n}\n';
		const newText =
			'// String helpers shared across inkpress.\n\nimport { toSlug } from "../text/slug.js";\n\n/** @deprecated Use `toSlug` from `src/text/slug.js`. Kept for external callers. */\nexport const slugify = toSlug;\n';
		expect(prepare({ path: "src/utils/strings.js", edits: `[{"oldText">${oldText}`, newText })).toEqual({
			path: "src/utils/strings.js",
			edits: [{ oldText, newText }],
		});
	});

	it("rejects a repaired edits string sent with a second, top-level newText", () => {
		expect(() => prepare({ path: "a.js", edits: '[{"oldText">a","newText":"b"}]', newText: "c" })).toThrow(
			FLAT_FORM_HINT,
		);
	});
});

describe("write tool arguments", () => {
	it("accepts file_text as content", () => {
		const write = createWriteToolDefinition(process.cwd());
		expect(write.prepareArguments!({ path: "tests/test_tally.py", file_text: "import os\n" })).toEqual({
			path: "tests/test_tally.py",
			content: "import os\n",
		});
	});
});
