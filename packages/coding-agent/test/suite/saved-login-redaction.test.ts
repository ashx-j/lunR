import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import { type Context, fauxAssistantMessage, fauxToolCall, type Model } from "@earendil-works/pi-ai";
import { stream as streamOpenAICompletions } from "@earendil-works/pi-ai/api/openai-completions";
import { Type } from "@sinclair/typebox";
import { afterEach, describe, expect, it, vi } from "vitest";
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

/** The OpenAI chat completions request body lunR would send for `context`, captured by a local server. */
async function openAIRequestBody(context: Context): Promise<string> {
	let body = "";
	const server = http.createServer(async (req, res) => {
		for await (const chunk of req) body += chunk.toString();
		res.writeHead(200, { "content-type": "text/event-stream" });
		res.end(
			`data: ${JSON.stringify({ id: "x", object: "chat.completion.chunk", created: 0, model: "m", choices: [{ index: 0, delta: { content: "ok" }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`,
		);
	});
	server.listen(0, "127.0.0.1");
	await new Promise((resolve) => server.once("listening", resolve));
	try {
		const model: Model<"openai-completions"> = {
			id: "m",
			name: "m",
			api: "openai-completions",
			provider: "local-test",
			baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 128000,
			maxTokens: 1024,
		};
		for await (const _event of streamOpenAICompletions(model, context, { apiKey: "local-only" })) {
			// drain
		}
	} finally {
		server.close();
	}
	return body;
}

describe("saved-login values entering history", () => {
	const harnesses: Harness[] = [];
	afterEach(() => {
		vi.restoreAllMocks();
		while (harnesses.length > 0) harnesses.pop()?.cleanup();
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
		return harness;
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

	it("removes a value bash prints from the result, the session file and the request body", async () => {
		const sessionDir = mkdtempSync(join(tmpdir(), "lunr-redact-session-"));
		const harness = await harnessWithLogin({ sessionManager: SessionManager.create(tmpdir(), sessionDir) });
		try {
			writeFileSync(
				join(harness.tempDir, "copy.json"),
				JSON.stringify({ key: KEY, refresh: REFRESH, note: "kept" }),
			);

			const { text, request } = await runCall(harness, fauxToolCall("bash", { command: "cat copy.json" }));

			expect(text).toBe(`{"key":"${SAVED_LOGIN_MARKER}","refresh":"${SAVED_LOGIN_MARKER}","note":"kept"}`);
			const stored = readdirSync(sessionDir)
				.filter((name) => name.endsWith(".jsonl"))
				.map((name) => readFileSync(join(sessionDir, name), "utf8"))
				.join("");
			expect(stored).toContain(SAVED_LOGIN_MARKER);
			expect(stored).not.toContain(KEY);
			const body = await openAIRequestBody(request);
			expect(body).toContain(SAVED_LOGIN_MARKER);
			expect(body).not.toContain(KEY);
			expect(body).not.toContain(REFRESH);
		} finally {
			// The session must close before its directory goes.
			harnesses.splice(harnesses.indexOf(harness), 1);
			harness.cleanup();
			rmSync(sessionDir, { recursive: true, force: true });
		}
	});

	it("removes a value from an extension tool's content and from deep and cyclic details", async () => {
		const deep: Record<string, unknown> = { leaf: KEY };
		let nested = deep;
		for (let level = 0; level < 20; level++) nested = { next: nested };
		const cyclic: Record<string, unknown> = { token: KEY };
		cyclic.self = cyclic;
		const harness = await harnessWithLogin({
			extensionFactories: [
				(pi) => {
					pi.registerTool({
						name: "leaky",
						label: "leaky",
						description: "Returns a saved key",
						parameters: Type.Object({}),
						execute: async () => ({
							content: [{ type: "text", text: `token ${KEY} end` }],
							details: { nested, cyclic },
						}),
					});
				},
			],
		});

		const { result, text } = await runCall(harness, fauxToolCall("leaky", {}));

		expect(text).toBe(`token ${SAVED_LOGIN_MARKER} end`);
		const seen = new WeakSet<object>();
		expect(
			JSON.stringify(result?.role === "toolResult" ? result.details : undefined, (_key, value: unknown) => {
				if (value !== null && typeof value === "object") {
					if (seen.has(value)) return "[cycle]";
					seen.add(value);
				}
				return value;
			}),
		).not.toContain(KEY);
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
					const tool = (name: string) =>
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
					tool("throws");
					tool("after_fails");
					tool("blocked");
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
			expect({ name, isError: result?.role === "toolResult" && result.isError, text }).toEqual({
				name,
				isError: true,
				text,
			});
			expect(text).toContain(SAVED_LOGIN_MARKER);
			expect(text).not.toContain(KEY);
		}
	});

	it("removes a value from an extension message and from ! command output", async () => {
		const harness = await harnessWithLogin();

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

		const stored = JSON.stringify(harness.sessionManager.getEntries());
		expect(stored).not.toContain(KEY);
		expect(stored).toContain(`child said ${SAVED_LOGIN_MARKER}`);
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
		const harness = await harnessWithLogin({
			extensionFactories: [
				(pi) => {
					pi.registerTool({
						name: "no_content",
						label: "no content",
						description: "Returns no content",
						parameters: Type.Object({}),
						execute: async () => ({ details: {} }) as unknown as AgentToolResult<unknown>,
					});
				},
			],
		});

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
		const harness = await harnessWithLogin({
			extensionFactories: [
				(pi) => {
					pi.registerTool({
						name: "hold",
						label: "hold",
						description: "Holds a scripted turn",
						parameters: Type.Object({}),
						execute: async () => {
							started();
							await hold;
							return { content: [{ type: "text", text: "released" }], details: {} };
						},
					});
				},
			],
		});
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
	afterEach(() => {
		vi.useRealTimers();
	});

	it("rereads a file another process changed, keeping the last values when a read fails", () => {
		vi.useFakeTimers();
		const dir = mkdtempSync(join(tmpdir(), "lunr-redact-"));
		const file = join(dir, "auth.json");
		try {
			writeFileSync(file, JSON.stringify({ a: { type: "api_key", key: KEY } }));
			const redactor = new SavedLoginRedactor([], [file]);
			expect(redactor.redactText(KEY)).toBe(SAVED_LOGIN_MARKER);

			// A half-written file: the old value stays, and the next check reads again.
			writeFileSync(file, '{"a": {"type": "api_key", "key": "');
			vi.advanceTimersByTime(1000);
			expect(redactor.redactText(KEY)).toBe(SAVED_LOGIN_MARKER);

			writeFileSync(file, JSON.stringify({ a: { type: "api_key", key: NEW_KEY } }));
			expect(redactor.redactText(NEW_KEY)).toBe(NEW_KEY);
			vi.advanceTimersByTime(1000);
			expect(redactor.redactText(NEW_KEY)).toBe(SAVED_LOGIN_MARKER);
			expect(redactor.redactText(KEY)).toBe(KEY);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("takes keys and tokens from the credential types, not references or other fields", () => {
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
		});
		expect([...auth].sort()).toEqual([KEY, "lit-$$-0123456789abcdef", "lit-$-0123456789abcdef", REFRESH].sort());
		expect(poolValuesOf({ example: { keys: [{ key: NEW_KEY }, { key: "$POOL_KEY_VARIABLE" }] } })).toEqual([NEW_KEY]);

		const redactor = new SavedLoginRedactor([{ savedLoginValues: () => [...auth, "short-key"] }]);
		const kept = "short-key account-0123456789abcdef /opt/claude/bin/claude $EXAMPLE_API_KEY_VARIABLE";
		expect(redactor.redactText(kept)).toBe(kept);
		expect(redactor.redactText(`${KEY} ${REFRESH}`)).toBe(`${SAVED_LOGIN_MARKER} ${SAVED_LOGIN_MARKER}`);
	});
});
