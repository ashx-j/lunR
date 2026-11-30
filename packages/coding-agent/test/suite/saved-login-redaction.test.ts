import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Context, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { Type } from "@sinclair/typebox";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SAVED_LOGIN_MARKER, SavedLoginRedactor, savedLoginValuesOf } from "../../src/core/saved-login-redaction.ts";
import { createHarness, getMessageText, type Harness } from "./harness.ts";

// Made-up values; no real login is read.
const KEY = "sk-test-0123456789abcdefghijklmnop";
const NEW_KEY = "sk-test-zyxwvutsrqponmlkjihgfedcba";
const REFRESH = "rt-test-ABCDEFGHIJKLMNOPQRSTUVWX";

describe("saved-login values in tool output", () => {
	const harnesses: Harness[] = [];
	afterEach(() => {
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

	// Runs one message with `call`, then records what the next provider request carried.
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
		const result = harness.session.messages.find((message) => message.role === "toolResult");
		return {
			text: getMessageText(result),
			request: JSON.stringify(nextRequest?.messages),
			session: JSON.stringify(harness.sessionManager.getEntries()),
		};
	}

	it("removes a saved key that bash prints, from the result, the request and the session", async () => {
		const harness = await harnessWithLogin();
		writeFileSync(join(harness.tempDir, "copy.json"), JSON.stringify({ key: KEY, refresh: REFRESH, note: "kept" }));

		const { text, request, session } = await runCall(harness, fauxToolCall("bash", { command: "cat copy.json" }));

		expect(text).toBe(`{"key":"${SAVED_LOGIN_MARKER}","refresh":"${SAVED_LOGIN_MARKER}","note":"kept"}`);
		expect(request).not.toContain(KEY);
		expect(session).not.toContain(KEY);
		expect(session).not.toContain(REFRESH);
	});

	it("removes a saved key from an extension tool's result and details", async () => {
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
							details: { raw: KEY },
						}),
					});
				},
			],
		});

		const { text, request, session } = await runCall(harness, fauxToolCall("leaky", {}));

		expect(text).toBe(`token ${SAVED_LOGIN_MARKER} end`);
		expect(request).not.toContain(KEY);
		expect(session).not.toContain(KEY);
	});

	it("removes a key saved during the session", async () => {
		const harness = await harnessWithLogin();
		await harness.authStorage.modify("example", async () => ({ type: "api_key", key: NEW_KEY }));
		writeFileSync(join(harness.tempDir, "new.txt"), `${NEW_KEY}\n`);

		const { text } = await runCall(harness, fauxToolCall("read", { path: "new.txt" }));

		expect(text).toContain(SAVED_LOGIN_MARKER);
		expect(text).not.toContain(NEW_KEY);
	});

	it("removes a saved key from extension messages and ! command output", async () => {
		const harness = await harnessWithLogin();

		await harness.session.sendCustomMessage({
			customType: "subagent-result",
			content: `child said ${KEY}`,
			display: true,
		});
		harness.session.recordBashResult("cat copy.json", {
			output: `${KEY}\n`,
			exitCode: 0,
			cancelled: false,
			truncated: false,
		});

		const session = JSON.stringify(harness.sessionManager.getEntries());
		expect(session).not.toContain(KEY);
		expect(session).toContain(`child said ${SAVED_LOGIN_MARKER}`);
	});

	it("leaves output alone when it holds no saved value", async () => {
		const harness = await harnessWithLogin();

		const { text } = await runCall(harness, fauxToolCall("bash", { command: "echo short sk-test-0123" }));

		expect(text).toBe("short sk-test-0123\n");
	});
});

describe("SavedLoginRedactor", () => {
	it("reads a saved-login file another process rewrites", async () => {
		const dir = mkdtempSync(join(tmpdir(), "lunr-redact-"));
		const file = join(dir, "auth.json");
		try {
			writeFileSync(file, JSON.stringify({ a: { type: "api_key", key: KEY } }));
			const redactor = new SavedLoginRedactor([], [file]);
			expect(redactor.redactText(KEY)).toBe(SAVED_LOGIN_MARKER);

			writeFileSync(file, JSON.stringify({ a: { type: "api_key", key: NEW_KEY } }));
			await vi.waitFor(() => expect(redactor.redactText(NEW_KEY)).toBe(SAVED_LOGIN_MARKER), { timeout: 5000 });
			redactor.close();
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("takes only credential fields, and skips short values and command or environment references", () => {
		const data = {
			a: { type: "api_key", key: "!op read op://vault/key-item" },
			// biome-ignore lint/suspicious/noTemplateCurlyInString: an environment reference, not a template
			b: { type: "api_key", key: "${EXAMPLE_API_KEY_VARIABLE}" },
			c: { type: "api_key", key: "short-key" },
			d: { type: "oauth", access: KEY, refresh: REFRESH, expires: 0, accountId: "account-0123456789abcdef" },
			e: { type: "external_claude_code", command: "/home/me/.lunr/agent/claude-code/bin/claude" },
		};
		const redactor = new SavedLoginRedactor([{ savedLoginValues: () => savedLoginValuesOf(data) }]);
		const kept =
			"!op read op://vault/key-item short-key account-0123456789abcdef /home/me/.lunr/agent/claude-code/bin/claude";

		expect(redactor.redactText(kept)).toBe(kept);
		expect(redactor.redactText(`${KEY} ${REFRESH}`)).toBe(`${SAVED_LOGIN_MARKER} ${SAVED_LOGIN_MARKER}`);
	});
});
