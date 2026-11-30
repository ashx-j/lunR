import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import ts from "typescript";

// Fails on relative `.js` specifiers in .ts files, and on imports from coding-agent `core/` into `modes/`
// (core must load without the TUI). The pairs below are the only core-to-modes imports allowed.
const codingAgentSrc = "packages/coding-agent/src";
const themeReason =
	"the theme is shared state: the extension API exposes Theme and ctx.ui.theme in every mode, and the " +
	"resource loader and HTML export read it. It stays in modes/ because user theme files link theme-schema.json by that path";
const allowedCoreToModes = new Map([
	["core/agent-session.ts -> modes/interactive/theme/theme.ts", themeReason],
	["core/resource-loader.ts -> modes/interactive/theme/theme.ts", themeReason],
	["core/extensions/runner.ts -> modes/interactive/theme/theme.ts", themeReason],
	["core/extensions/types.ts -> modes/interactive/theme/theme.ts", themeReason],
	["core/export-html/index.ts -> modes/interactive/theme/theme.ts", themeReason],
	["core/export-html/tool-renderer.ts -> modes/interactive/theme/theme.ts", themeReason],
	[
		"core/agent-session.ts -> modes/interactive/tool-renderers/index.ts",
		"HTML export draws built-in tools with the TUI renderers; exportToHtml imports them lazily",
	],
]);

// `any` type keywords the parser sees in non-declaration .ts files under coding-agent core/ and modes/
// (`: any`, `as any`, `<any>`, generic arguments and defaults; not comments or strings), permitted per file.
// A file above its count fails. A file below it fails too, so the entry is lowered in the same change and
// the freed count cannot be spent in another file. `npm run check:any-count` runs this script alone.
const permittedAnyKeywords = new Map([
	// ToolRenderContext/ToolDefinition/defineTool/registerTool "any tool" defaults and AnyToolDefinition (8),
	// and the tool_execution_* event payloads that published extensions read without narrowing (4).
	["core/extensions/types.ts", 12],
	// ToolDef = ToolDefinition<any, any>: a list of differently typed tools.
	["core/tools/index.ts", 2],
	// wrapToolDefinitions: a list of differently typed tools in, AgentTool<any>[] out.
	["core/tools/tool-definition-wrapper.ts", 3],
	// ToolExecutionComponent holds and renders any tool's ToolDefinition (public constructor parameter).
	["modes/interactive/components/tool-execution.ts", 8],
	// ToolRenderer's "any tool" generic defaults.
	["modes/interactive/tool-renderers/render-utils.ts", 3],
]);
const anyKeywordCounts = new Map();

const ignoredDirectories = new Set([".git", "builtin-extensions", "coverage", "dist", "node_modules"]);
const ignoredRootDirectories = new Set(["codex", "extension-repos", "hermes-agent", "kimi-cli", "pi"]);
const files = [];

function collectTypescriptFiles(directory) {
	for (const entry of readdirSync(directory, { withFileTypes: true })) {
		if (entry.isDirectory()) {
			if (!ignoredDirectories.has(entry.name) && !(directory === "." && ignoredRootDirectories.has(entry.name))) {
				collectTypescriptFiles(join(directory, entry.name));
			}
			continue;
		}

		if (entry.isFile() && entry.name.endsWith(".ts") && !entry.name.endsWith(".d.ts")) {
			files.push(join(directory, entry.name));
		}
	}
}

function isRelativeJavaScriptSpecifier(specifier) {
	return /^\.\.?\//.test(specifier) && /\.js(?:[?#].*)?$/.test(specifier);
}

function getImportTypeSpecifier(node) {
	if (!ts.isLiteralTypeNode(node.argument)) return undefined;
	if (!ts.isStringLiteralLike(node.argument.literal)) return undefined;
	return node.argument.literal;
}

const failures = [];
const layerFailures = [];

collectTypescriptFiles(".");

for (const file of files.sort()) {
	const sourceText = readFileSync(file, "utf8");
	const sourceFile = ts.createSourceFile(file, sourceText, ts.ScriptTarget.Latest, true);

	const fromSrc = relative(codingAgentSrc, file);
	const inCore = fromSrc.startsWith("core/");
	const countsAny = inCore || fromSrc.startsWith("modes/");

	function checkSpecifier(node) {
		const { line, character } = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
		if (isRelativeJavaScriptSpecifier(node.text)) failures.push(`${file}:${line + 1}:${character + 1}: ${node.text}`);
		if (!inCore || !/^\.\.?\//.test(node.text)) return;
		const target = relative(codingAgentSrc, join(dirname(file), node.text));
		if (target.startsWith("modes/") && !allowedCoreToModes.has(`${fromSrc} -> ${target}`)) {
			layerFailures.push(`${file}:${line + 1}:${character + 1}: ${node.text}`);
		}
	}

	function visit(node) {
		if (countsAny && node.kind === ts.SyntaxKind.AnyKeyword) {
			anyKeywordCounts.set(fromSrc, (anyKeywordCounts.get(fromSrc) ?? 0) + 1);
		}
		if (ts.isImportDeclaration(node) && ts.isStringLiteralLike(node.moduleSpecifier)) {
			checkSpecifier(node.moduleSpecifier);
		} else if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteralLike(node.moduleSpecifier)) {
			checkSpecifier(node.moduleSpecifier);
		} else if (
			ts.isCallExpression(node) &&
			node.expression.kind === ts.SyntaxKind.ImportKeyword &&
			node.arguments[0] &&
			ts.isStringLiteralLike(node.arguments[0])
		) {
			checkSpecifier(node.arguments[0]);
		} else if (ts.isImportTypeNode(node)) {
			const specifier = getImportTypeSpecifier(node);
			if (specifier) checkSpecifier(specifier);
		}

		ts.forEachChild(node, visit);
	}

	visit(sourceFile);
}

if (failures.length > 0) {
	console.error("Relative .js imports are not allowed in non-declaration .ts files:");
	for (const failure of failures) console.error(`  ${failure}`);
}
if (layerFailures.length > 0) {
	console.error(
		"coding-agent core/ must not import modes/. Move drawing code to modes/interactive (see tool-renderers/):",
	);
	for (const failure of layerFailures) console.error(`  ${failure}`);
}
const anyFailures = [];
for (const [file, count] of anyKeywordCounts) {
	const permitted = permittedAnyKeywords.get(file) ?? 0;
	if (count > permitted) anyFailures.push(`${file}: ${count} \`any\` keywords, ${permitted} permitted`);
}
for (const [file, permitted] of permittedAnyKeywords) {
	const count = anyKeywordCounts.get(file) ?? 0;
	if (count < permitted) anyFailures.push(`${file}: ${count} \`any\` keywords, ${permitted} permitted; lower the entry`);
}
if (anyFailures.length > 0) {
	console.error(
		"coding-agent core/ and modes/ permit `any` only at the listed sites. Use a real type, unknown with a check, or a generic:",
	);
	for (const failure of anyFailures) console.error(`  ${failure}`);
}
if (failures.length > 0 || layerFailures.length > 0 || anyFailures.length > 0) process.exit(1);
