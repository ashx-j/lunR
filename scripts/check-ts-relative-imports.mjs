import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import ts from "typescript";

// Fails on relative `.js` specifiers in .ts files, and on imports from coding-agent `core/` into `modes/`
// (core must load without the TUI). The pair below is the only core-to-modes import allowed, and only as a
// lazy `import()`: a static import of the same pair would load the TUI renderers with agent-session.
// Only string-literal specifiers are checked; an `import()` of a variable is not seen.
const codingAgentSrc = "packages/coding-agent/src";
const allowedCoreToModes = new Map([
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
	// Tool = AgentTool<any>, the published return type of createCodingTools/createReadOnlyTools, and
	// ToolDef = ToolDefinition<any, any>, a list of differently typed tools.
	["core/tools/index.ts", 3],
	// The published wrappers between ToolDefinition and AgentTool, kept as on dev.
	["core/tools/tool-definition-wrapper.ts", 8],
	// ToolExecutionComponent holds and renders any tool's ToolDefinition (public constructor parameter), and
	// passes its loosely typed result content to the renderer, kept as on dev.
	["modes/interactive/components/tool-execution.ts", 9],
	// ToolRenderer's "any tool" generic defaults.
	["modes/interactive/tool-renderers/render-utils.ts", 3],
]);
const anyKeywordLines = new Map();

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

	// Forward slashes on every platform, so the prefix tests and the allow-list key match on Windows too.
	const fromSrc = relative(codingAgentSrc, file).replaceAll("\\", "/");
	const inCore = fromSrc.startsWith("core/");
	const countsAny = inCore || fromSrc.startsWith("modes/");

	function checkSpecifier(node, lazy = false) {
		const { line, character } = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
		if (isRelativeJavaScriptSpecifier(node.text)) failures.push(`${file}:${line + 1}:${character + 1}: ${node.text}`);
		if (!inCore || !/^\.\.?\//.test(node.text)) return;
		const target = relative(codingAgentSrc, join(dirname(file), node.text)).replaceAll("\\", "/");
		if (target.startsWith("modes/") && !(lazy && allowedCoreToModes.has(`${fromSrc} -> ${target}`))) {
			layerFailures.push(`${file}:${line + 1}:${character + 1}: ${node.text}`);
		}
	}

	function visit(node) {
		if (countsAny && node.kind === ts.SyntaxKind.AnyKeyword) {
			const lines = anyKeywordLines.get(fromSrc) ?? [];
			lines.push(sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1);
			anyKeywordLines.set(fromSrc, lines);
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
			checkSpecifier(node.arguments[0], true);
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
// A file whose count is off is reported with the lines of all its `any` sites, to find the changed one.
const anyFailures = [];
for (const file of new Set([...anyKeywordLines.keys(), ...permittedAnyKeywords.keys()])) {
	const lines = anyKeywordLines.get(file) ?? [];
	const permitted = permittedAnyKeywords.get(file) ?? 0;
	if (lines.length === permitted) continue;
	const hint = lines.length < permitted ? "; lower the entry" : "";
	anyFailures.push(`${file}: ${lines.length} \`any\` keywords, ${permitted} permitted${hint} (lines ${lines.join(", ") || "none"})`);
}
if (anyFailures.length > 0) {
	console.error(
		"coding-agent core/ and modes/ permit `any` only at the listed sites. Use a real type, unknown with a check, or a generic:",
	);
	for (const failure of anyFailures) console.error(`  ${failure}`);
}
if (failures.length > 0 || layerFailures.length > 0 || anyFailures.length > 0) process.exit(1);
