import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import { type Context, fauxAssistantMessage, fauxToolCall, type Model } from "@earendil-works/pi-ai";
import { stream as streamAnthropic } from "@earendil-works/pi-ai/api/anthropic-messages";
import { stream as streamOpenAICompletions } from "@earendil-works/pi-ai/api/openai-completions";
import { Type } from "@sinclair/typebox";
import { afterEach, describe, expect, it, vi } from "vitest";
import { serializeConversation } from "../../src/core/compaction/utils.ts";
import { convertToLlm } from "../../src/core/messages.ts";
import {
	authValuesOf,
	poolValuesOf,
	SAVED_LOGIN_MARKER,
	SAVED_LOGIN_WITHHELD,
	SavedLoginRedactor,
} from "../../src/core/saved-login-redaction.ts";
import { SessionManager } from "../../src/core/session-manager.ts";
import { createHarness, getMessageText, type Harness } from "./harness.ts";

// Made-up values; no real login is read.
const KEY = "sk-test-0123456789abcdefghijklmnop";
const NEW_KEY = "sk-test-zyxwvutsrqponmlkjihgfedcba";
const REFRESH = "rt-test-ABCDEFGHIJKLMNOPQRSTUVWX";
const MULTILINE_KEY = "ml-test-first-line-0123\nml-test-second-line-4567";

/** The request bodies the OpenAI chat completions and Anthropic messages serializers build for `context`. */
async function requestBodies(context: Context): Promise<string[]> {
	const bodies: string[] = [];
	const base = {
		id: "m",
		name: "m",
		provider: "local-test",
		baseUrl: "http://127.0.0.1:1",
		reasoning: false,
		input: ["text" as const],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128000,
		maxTokens: 1024,
	};
	const capture = { apiKey: "local-only", onPayload: (payload: unknown) => void bodies.push(JSON.stringify(payload)) };
	const openai: Model<"openai-completions"> = { ...base, api: "openai-completions" };
	const anthropic: Model<"anthropic-messages"> = { ...base, api: "anthropic-messages" };
	// The port refuses the connection; the body is built and captured before that.
	for await (const _event of streamOpenAICompletions(openai, context, capture)) {
		// drain
	}
	for await (const _event of streamAnthropic(anthropic, context, capture)) {
		// drain
	}
	expect(bodies).toHaveLength(2);
	return bodies;
}

const sessionFileText = (dir: string): string =>
	readdirSync(dir)
		.filter((name) => name.endsWith(".jsonl"))
		.map((name) => readFileSync(join(dir, name), "utf8"))
		.join("");

/** Serializes through a prototype method and holds a private field a copy would lose. */
class PrivateHolder {
	#value = KEY;
	toJSON() {
		return { exposed: this.#value };
	}
}

describe("saved-login values entering history", () => {
	const harnesses: Harness[] = [];
	const dirs: string[] = [];
	afterEach(() => {
		vi.restoreAllMocks();
		// Sessions close before their directories go.
		while (harnesses.length > 0) harnesses.pop()?.cleanup();
		while (dirs.length > 0) rmSync(dirs.pop() ?? "", { recursive: true, force: true });
	});

	async function harnessWithLogin(options: Parameters<typeof createHarness>[0] = {}) {
		const harness = await createHarness(options);
		harnesses.push(harness);
		await harness.authStorage.modify("example", async () => ({ type: "api_key", key: KEY }));
		await harness.authStorage.modify("example-oauth", async () => ({
			type: "oauth",
			access: "short",
			refresh: REFRESH,
			expires: 0,
		}));
		await harness.authStorage.modify("example-multiline", async () => ({ type: "api_key", key: MULTILINE_KEY }));
		return harness;
	}

	async function harnessOnDisk(options: Parameters<typeof createHarness>[0] = {}) {
		const sessionDir = mkdtempSync(join(tmpdir(), "lunr-redact-session-"));
		dirs.push(sessionDir);
		const harness = await harnessWithLogin({
			...options,
			sessionManager: SessionManager.create(tmpdir(), sessionDir),
		});
		return { harness, sessionDir };
	}

	// Runs one message with `call`, then returns its result and the context of the next provider request.
	async function runCall(harness: Harness, call: ReturnType<typeof fauxToolCall>) {
		let nextRequest: Context | undefined;
		harness.setResponses([
			fauxAssistantMessage([call], { stopReason: "toolUse" }),
			(context) => {
				nextRequest = context;
				return fauxAssistantMessage("done");
			},
		]);
		await harness.session.prompt("go");
		const results = harness.session.messages.filter((message) => message.role === "toolResult");
		const result = results[results.length - 1];
		if (!nextRequest) throw new Error("no follow-up request");
		return { result, text: getMessageText(result), request: nextRequest };
	}

	const tool = (
		name: string,
		execute: () => Promise<AgentToolResult<unknown>>,
	): Parameters<typeof createHarness>[0] => ({
		extensionFactories: [
			(pi) => {
				pi.registerTool({ name, label: name, description: name, parameters: Type.Object({}), execute });
			},
		],
	});

	it("removes a value bash prints from the result, the session file and both request bodies", async () => {
		const { harness, sessionDir } = await harnessOnDisk();
		writeFileSync(join(harness.tempDir, "copy.json"), JSON.stringify({ key: KEY, refresh: REFRESH, note: "kept" }));

		const { text, request } = await runCall(harness, fauxToolCall("bash", { command: "cat copy.json" }));

		expect(text).toBe(`{"key":"${SAVED_LOGIN_MARKER}","refresh":"${SAVED_LOGIN_MARKER}","note":"kept"}`);
		expect(sessionFileText(sessionDir)).not.toContain(KEY);
		for (const body of await requestBodies(request)) {
			expect(body).toContain(SAVED_LOGIN_MARKER);
			expect(body).not.toContain(KEY);
			expect(body).not.toContain(REFRESH);
		}
	});

	it("removes a value split across 2 text blocks of 1 result from both request bodies and compaction", async () => {
		const half = KEY.length / 2;
		const multilineHalf = MULTILINE_KEY.indexOf("\n");
		const harness = await harnessWithLogin(
			tool("split", async () => ({
				content: [
					{ type: "text", text: `a ${KEY.slice(0, half)}` },
					{ type: "text", text: `${KEY.slice(half)} b ${MULTILINE_KEY.slice(0, multilineHalf)}` },
					{ type: "text", text: `${MULTILINE_KEY.slice(multilineHalf + 1)} c` },
				],
				details: {},
			})),
		);

		const { request } = await runCall(harness, fauxToolCall("split", {}));

		const texts = [...(await requestBodies(request)), serializeConversation(convertToLlm(harness.session.messages))];
		for (const text of texts) {
			expect(text).toContain(SAVED_LOGIN_MARKER);
			for (const part of [KEY, KEY.slice(0, KEY.length / 2), JSON.stringify(MULTILINE_KEY).slice(1, -1)]) {
				expect(text).not.toContain(part);
			}
			expect(text).not.toContain(MULTILINE_KEY);
		}
	});

	it("writes every session line filtered: details with toJSON, a custom entry and an extension summary", async () => {
		const { harness, sessionDir } = await harnessOnDisk({
			settings: { compaction: { keepRecentTokens: 1 } },
			extensionFactories: [
				(pi) => {
					pi.registerTool({
						name: "detailed",
						label: "detailed",
						description: "detailed",
						parameters: Type.Object({}),
						execute: async () => {
							pi.appendEntry("intercom_received", { reply: `reply with ${KEY}` });
							return {
								content: [{ type: "text", text: "done" }],
								details: { holder: new PrivateHolder(), plain: KEY },
							};
						},
					});
					pi.on("session_before_compact", async (event) => ({
						compaction: {
							summary: `summary mentions ${NEW_KEY} and ${KEY}`,
							firstKeptEntryId: event.preparation.firstKeptEntryId,
							tokensBefore: event.preparation.tokensBefore,
						},
					}));
				},
			],
		});

		const { result } = await runCall(harness, fauxToolCall("detailed", {}));
		expect(result?.role === "toolResult" && result.isError).toBe(false);
		await harness.session.compact();

		const stored = sessionFileText(sessionDir);
		expect(stored).toContain('"exposed"');
		expect(stored).toContain("intercom_received");
		expect(stored).toContain("summary mentions");
		expect(stored).not.toContain(KEY);
		const summary = harness.session.messages.find((message) => message.role === "compactionSummary");
		expect(summary?.role === "compactionSummary" && summary.summary).toContain(SAVED_LOGIN_MARKER);
		expect(JSON.stringify(summary)).not.toContain(KEY);
	});

	it("completes the turn when details hold a class instance next to a saved value", async () => {
		const { harness, sessionDir } = await harnessOnDisk(
			tool("holder", async () => ({
				content: [{ type: "text", text: `see ${KEY}` }],
				details: { holder: new PrivateHolder(), plain: KEY },
			})),
		);

		const { text } = await runCall(harness, fauxToolCall("holder", {}));

		expect(text).toBe(`see ${SAVED_LOGIN_MARKER}`);
		const stored = sessionFileText(sessionDir);
		expect(stored).toContain('"toolName":"holder"');
		expect(stored).not.toContain(KEY);
	});

	it("removes a value saved after the matcher was already in use", async () => {
		const harness = await harnessWithLogin();
		writeFileSync(join(harness.tempDir, "old.txt"), `${KEY}\n`);
		writeFileSync(join(harness.tempDir, "new.txt"), `${NEW_KEY}\n`);
		expect((await runCall(harness, fauxToolCall("read", { path: "old.txt" }))).text).not.toContain(KEY);

		await harness.authStorage.modify("example", async () => ({ type: "api_key", key: NEW_KEY }));
		const { text } = await runCall(harness, fauxToolCall("read", { path: "new.txt" }));

		expect(text).toContain(SAVED_LOGIN_MARKER);
		expect(text).not.toContain(NEW_KEY);
	});

	it("removes a value from results the agent loop makes itself", async () => {
		const harness = await harnessWithLogin({
			extensionFactories: [
				(pi) => {
					for (const name of ["throws", "after_fails", "blocked"]) {
						pi.registerTool({
							name,
							label: name,
							description: name,
							parameters: Type.Object({}),
							execute: async () => {
								if (name === "throws") throw new Error(`could not use ${KEY}`);
								return { content: [{ type: "text", text: "fine" }], details: {} };
							},
						});
					}
					pi.on("tool_call", async (event) =>
						event.toolName === "blocked" ? { block: true, reason: `blocked: ${KEY}` } : undefined,
					);
				},
			],
		});
		// The loop replaces a result whose afterToolCall hook throws with the hook's error.
		const afterToolCall = harness.session.agent.afterToolCall;
		harness.session.agent.afterToolCall = async (context, signal) => {
			if (context.toolCall.name === "after_fails") throw new Error(`hook failed near ${KEY}`);
			return afterToolCall?.(context, signal);
		};

		for (const name of ["throws", "after_fails", "blocked"]) {
			const { result, text } = await runCall(harness, fauxToolCall(name, {}));
			expect({ name, isError: result?.role === "toolResult" && result.isError }).toEqual({ name, isError: true });
			expect(text).toContain(SAVED_LOGIN_MARKER);
			expect(text).not.toContain(KEY);
		}
	});

	it("removes a value from an extension message and from ! command output", async () => {
		const { harness, sessionDir } = await harnessOnDisk();

		await harness.session.sendCustomMessage({
			customType: "subagent-result",
			content: `child said ${KEY}`,
			display: true,
			details: { output: KEY },
		});
		harness.session.recordBashResult("cat copy.json", {
			output: `${KEY}\n`,
			exitCode: 0,
			cancelled: false,
			truncated: false,
		});
		await runCall(harness, fauxToolCall("bash", { command: "true" }));

		const context = JSON.stringify(convertToLlm(harness.session.messages));
		expect(context).toContain(`child said ${SAVED_LOGIN_MARKER}`);
		expect(context).not.toContain(KEY);
		expect(sessionFileText(sessionDir)).not.toContain(KEY);
	});

	it("withholds a result when redaction throws", async () => {
		const harness = await harnessWithLogin();
		vi.spyOn(harness.session.modelRuntime.savedLogins, "redactContent").mockImplementation(() => {
			throw new Error("broken");
		});
		writeFileSync(join(harness.tempDir, "copy.txt"), `${KEY}\n`);

		const { result, text } = await runCall(harness, fauxToolCall("bash", { command: "cat copy.txt" }));

		expect(text).toBe(SAVED_LOGIN_WITHHELD);
		expect(result?.role === "toolResult" && result.isError).toBe(true);
	});

	// Untyped JS tools may omit content; with saved logins present it is still normalized to [].
	it("keeps a result without content working", async () => {
		const harness = await harnessWithLogin(
			tool("no_content", async () => ({ details: {} }) as unknown as AgentToolResult<unknown>),
		);

		const { result } = await runCall(harness, fauxToolCall("no_content", {}));

		expect(result?.content).toEqual([]);
		expect(result?.role === "toolResult" && result.isError).toBe(false);
	});

	it("lets the sender find and remove a queued message by its original handle", async () => {
		let started!: () => void;
		let release!: () => void;
		const didStart = new Promise<void>((resolve) => {
			started = resolve;
		});
		const hold = new Promise<void>((resolve) => {
			release = resolve;
		});
		const harness = await harnessWithLogin(
			tool("hold", async () => {
				started();
				await hold;
				return { content: [{ type: "text", text: "released" }], details: {} };
			}),
		);
		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("hold", {}), { stopReason: "toolUse" }),
			fauxAssistantMessage("done"),
		]);
		const run = harness.session.prompt("go");
		await didStart;
		const message = { customType: "notice", content: "notice", display: false, details: { fixture: KEY } };
		let found = false;
		let removed = false;
		try {
			await harness.session.sendCustomMessage(message, { deliverAs: "steer" });
			found = harness.session.hasQueuedCustomMessage(message);
			removed = harness.session.removeQueuedCustomMessage(message);
		} finally {
			release();
			await run;
		}

		expect({ found, removed }).toEqual({ found: true, removed: true });
	});

	it("leaves output alone when it holds no saved value", async () => {
		const harness = await harnessWithLogin();

		const { text } = await runCall(harness, fauxToolCall("bash", { command: "echo short sk-test-0123" }));

		expect(text).toBe("short sk-test-0123\n");
	});
});

describe("SavedLoginRedactor", () => {
	const dirs: string[] = [];
	afterEach(() => {
		while (dirs.length > 0) rmSync(dirs.pop() ?? "", { recursive: true, force: true });
	});

	function authFile(value: string) {
		const dir = mkdtempSync(join(tmpdir(), "lunr-redact-"));
		dirs.push(dir);
		const file = join(dir, "auth.json");
		writeFileSync(file, JSON.stringify({ a: { type: "api_key", key: value } }));
		return file;
	}

	it("sees a rewrite by another process in output 30 ms later", async () => {
		const file = authFile(KEY);
		const redactor = new SavedLoginRedactor([], [file]);
		expect(redactor.redactText(KEY)).toBe(SAVED_LOGIN_MARKER);

		const write = `require("fs").writeFileSync(${JSON.stringify(file)}, ${JSON.stringify(JSON.stringify({ a: { type: "api_key", key: NEW_KEY } }))})`;
		expect(spawnSync(process.execPath, ["-e", write]).status).toBe(0);
		await new Promise((resolve) => setTimeout(resolve, 30));

		expect(redactor.redactText(NEW_KEY)).toBe(SAVED_LOGIN_MARKER);
		// Removed from the file, so it left the set.
		expect(redactor.redactText(KEY)).toBe(KEY);
	});

	it("sees an equal-size rewrite that keeps the modification time, and retries a half-written file", () => {
		const file = authFile(KEY);
		const redactor = new SavedLoginRedactor([], [file]);
		expect(redactor.redactText(KEY)).toBe(SAVED_LOGIN_MARKER);
		const { atime, mtime } = statSync(file);

		writeFileSync(file, '{"a": {"type": "api_key", "key": "');
		expect(redactor.redactText(KEY)).toBe(SAVED_LOGIN_MARKER);

		writeFileSync(file, JSON.stringify({ a: { type: "api_key", key: NEW_KEY } }));
		utimesSync(file, atime, mtime);
		expect(redactor.redactText(NEW_KEY)).toBe(SAVED_LOGIN_MARKER);
	});

	it("keeps a session line valid when a match starts inside a JSON escape", () => {
		const value = "nescape-0123456789abcdef";
		const redactor = new SavedLoginRedactor([{ savedLoginValues: () => [value] }]);
		// A newline followed by the rest of the value serializes as `\n` + "escape-…": not the value.
		const escaped = JSON.stringify({ text: `out\n${value.slice(1)}` });
		expect(JSON.parse(redactor.redactSessionLine(escaped))).toEqual({ text: `out\n${value.slice(1)}` });
		// After a real backslash (an even run in the line) the value is still replaced.
		const real = JSON.stringify({ text: `C:\\keys\\${value}` });
		expect(JSON.parse(redactor.redactSessionLine(real))).toEqual({ text: `C:\\keys\\${SAVED_LOGIN_MARKER}` });
	});

	it("takes keys and tokens from the credential types, not references, other fields or the marker", () => {
		const auth = authValuesOf({
			command: { type: "api_key", key: "!op read op://vault/key-item" },
			// biome-ignore lint/suspicious/noTemplateCurlyInString: an environment reference, not a template
			env: { type: "api_key", key: "${EXAMPLE_API_KEY_VARIABLE}" },
			escaped: { type: "api_key", key: "lit-$$-0123456789abcdef" },
			oauth: { type: "oauth", access: KEY, refresh: REFRESH, expires: 0, accountId: "account-0123456789abcdef" },
			claude: {
				type: "external_claude_code",
				version: 3,
				manager: "claude-code",
				command: "/opt/claude/bin/claude",
			},
			marker: { type: "api_key", key: SAVED_LOGIN_MARKER },
		});
		expect(poolValuesOf({ example: { keys: [{ key: NEW_KEY }, { key: "$POOL_KEY_VARIABLE" }] } })).toEqual([NEW_KEY]);

		const redactor = new SavedLoginRedactor([{ savedLoginValues: () => [...auth, "short-key"] }]);
		const kept = `short-key account-0123456789abcdef /opt/claude/bin/claude $EXAMPLE_API_KEY_VARIABLE ${SAVED_LOGIN_MARKER}`;
		expect(redactor.redactText(kept)).toBe(kept);
		expect(redactor.redactText(`${KEY} ${REFRESH} lit-$-0123456789abcdef`)).toBe(
			`${SAVED_LOGIN_MARKER} ${SAVED_LOGIN_MARKER} ${SAVED_LOGIN_MARKER}`,
		);
	});
});
