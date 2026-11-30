#!/usr/bin/env node
/**
 * Fail if coding-agent `core/` and `modes/` hold more `any` keywords than allowedAnyKeywords.
 * It counts every `any` type keyword the TypeScript parser sees (`: any`, `as any`, `<any>`, generic
 * defaults), not comments or strings. The limit may only go down: lower the constant when the count drops.
 * What remains are the "any tool" generics of the public tool definition types (ToolDefinition,
 * ToolRenderContext, ToolRenderer), where function-parameter variance needs `any`.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";

const allowedAnyKeywords = 21;

const roots = ["packages/coding-agent/src/core", "packages/coding-agent/src/modes"];
const hits = [];

function collect(directory) {
	for (const entry of readdirSync(directory, { withFileTypes: true })) {
		const path = join(directory, entry.name);
		if (entry.isDirectory()) {
			collect(path);
			continue;
		}
		if (!entry.isFile() || !entry.name.endsWith(".ts") || entry.name.endsWith(".d.ts")) continue;
		const source = ts.createSourceFile(path, readFileSync(path, "utf8"), ts.ScriptTarget.Latest, true);
		const visit = (node) => {
			if (node.kind === ts.SyntaxKind.AnyKeyword) {
				const { line } = source.getLineAndCharacterOfPosition(node.getStart(source));
				hits.push(`${path}:${line + 1}`);
			}
			ts.forEachChild(node, visit);
		};
		visit(source);
	}
}

for (const root of roots) collect(root);

if (hits.length > allowedAnyKeywords) {
	console.error(`${hits.length} \`any\` keywords in coding-agent core/ and modes/; the limit is ${allowedAnyKeywords}.`);
	console.error("use a real type, unknown with narrowing, or a generic; the limit may only go down.");
	for (const hit of hits) console.error(`  ${hit}`);
	process.exit(1);
}

if (hits.length < allowedAnyKeywords) {
	console.log(`${hits.length} \`any\` keywords in core/ and modes/: lower the constant to ${hits.length} in scripts/check-any-count.mjs.`);
}
