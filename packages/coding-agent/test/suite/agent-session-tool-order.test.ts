import { existsSync } from "node:fs";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { Type } from "@sinclair/typebox";
import { afterEach, describe, expect, it } from "vitest";
import presentPlanExtension from "../../src/builtin-extensions/lunr-plan-tools.ts";
import { type PermissionMode, registerApprovalHandler } from "../../src/core/permissions.ts";
import { createHarness, getMessageText, type Harness } from "./harness.ts";

describe("AgentSession tool call order", () => {
	const harnesses: Harness[] = [];

	afterEach(() => {
		registerApprovalHandler(undefined);
		while (harnesses.length > 0) {
			harnesses.pop()?.cleanup();
		}
	});

	// One message: the first call switches the permission mode, the second writes a file.
	async function writeAfterModeSwitch(firstCall: ReturnType<typeof fauxToolCall>, startMode: PermissionMode) {
		const sessionRef: { current?: Harness["session"] } = {};
		const harness = await createHarness({
			extensionFactories: [
				presentPlanExtension,
				(pi) => {
					// Stands in for goal_complete, which restores read-only mode when its goal started there.
					pi.registerTool({
						name: "leave_goal",
						label: "leave goal",
						description: "Switch the session to read-only mode",
						parameters: Type.Object({}),
						execute: async () => {
							sessionRef.current?.setPermissionMode("read-only");
							return { content: [{ type: "text", text: "read-only" }], details: {} };
						},
					});
				},
			],
		});
		harnesses.push(harness);
		sessionRef.current = harness.session;
		harness.session.setPermissionMode(startMode);
		harness.setResponses([
			fauxAssistantMessage([firstCall, fauxToolCall("write", { path: "after.txt", content: "x" })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("done"),
		]);
		await harness.session.prompt("go");
		const results = harness.session.messages.filter((message) => message.role === "toolResult");
		return { harness, write: results[1], written: existsSync(join(harness.tempDir, "after.txt")) };
	}

	it("refuses a write after an earlier call in the same message switched to read-only", async () => {
		const { write, written } = await writeAfterModeSwitch(fauxToolCall("leave_goal", {}), "yolo");

		expect(write?.isError).toBe(true);
		expect(getMessageText(write)).toContain("Read-only mode is active");
		expect(written).toBe(false);
	});

	it("runs a write after an approved plan in the same message left read-only mode", async () => {
		registerApprovalHandler(async () => {
			harnesses[0]?.session.setPermissionMode("yolo");
			return { decision: "approve" };
		});
		const { write, written } = await writeAfterModeSwitch(
			fauxToolCall("present_plan", { summary: "write after.txt" }),
			"read-only",
		);

		expect(write?.isError).toBe(false);
		expect(written).toBe(true);
	});

	it("flags only calls that can change state", async () => {
		const harness = await createHarness();
		harnesses.push(harness);
		const mutates = (name: string, args: Record<string, unknown>) =>
			harness.session.agent.toolCallMutates?.({ type: "toolCall", id: name, name, arguments: args }, args);

		expect(mutates("read", { path: "a.txt" })).toBe(false);
		expect(mutates("bash", { command: "cat a.txt | head -5" })).toBe(false);
		expect(mutates("bash", { command: "echo data > a.txt" })).toBe(true);
		expect(mutates("write", { path: "a.txt", content: "x" })).toBe(true);
		expect(mutates("edit", { path: "a.txt", edits: [] })).toBe(true);
	});

	it("orders the tools that switch the permission mode, so later calls are decided after them", async () => {
		const harness = await createHarness();
		harnesses.push(harness);
		for (const name of ["present_plan", "goal_complete", "goal_blocked"]) {
			expect(
				harness.session.agent.toolCallMutates?.({ type: "toolCall", id: name, name, arguments: {} }, {}),
				name,
			).toBe(true);
		}
	});

	it("runs a bash read after an earlier bash write in the same message", async () => {
		const harness = await createHarness();
		harnesses.push(harness);
		harness.setResponses([
			fauxAssistantMessage(
				[
					fauxToolCall("bash", { command: "sleep 0.2; echo data > order.txt" }),
					fauxToolCall("bash", { command: "cat order.txt" }),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("done"),
		]);

		await harness.session.prompt("go");

		const results = harness.session.messages.filter((message) => message.role === "toolResult");
		expect(results.map((result) => result.isError)).toEqual([false, false]);
		expect(getMessageText(results[1])).toContain("data");
	});
});
