import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, expect, it, vi } from "vitest";

// The stdio transport is replaced by one end of an in-memory pair; the SDK Client and Server are real.
const pair = vi.hoisted(() => ({ client: undefined as InMemoryTransport | undefined }));
vi.mock("@modelcontextprotocol/sdk/client/stdio.js", () => ({
	// `new StdioClientTransport(...)` gets the object this function returns.
	StdioClientTransport: vi.fn(function InMemoryClientTransport() {
		return pair.client;
	}),
}));

import { McpServerManager } from "../src/builtin-extensions/pi-mcp-adapter/server-manager.ts";
import { SERVER_STREAM_RESULT_PATCH_METHOD } from "../src/builtin-extensions/pi-mcp-adapter/ui-stream-types.ts";

const manager = new McpServerManager();
afterEach(() => manager.closeAll());

it("delivers a valid result patch to its stream listener and reports an invalid one", async () => {
	const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
	pair.client = clientTransport;
	const server = new Server({ name: "patch-server", version: "1.0.0" }, { capabilities: { tools: {} } });
	server.setRequestHandler(ListToolsRequestSchema, () => ({ tools: [] }));
	await server.connect(serverTransport);
	const connection = await manager.connect("patch", { command: "unused" });
	const onerror = vi.fn();
	connection.client.onerror = onerror;
	const listener = vi.fn();
	manager.registerUiStreamListener("token-1", listener);

	await server.notification({
		method: SERVER_STREAM_RESULT_PATCH_METHOD,
		params: { streamToken: "token-1", result: { content: [{ type: "text", text: "partial" }] } },
	});
	await server.notification({ method: SERVER_STREAM_RESULT_PATCH_METHOD, params: { result: {} } });
	await server.notification({ method: "notifications/unrelated", params: {} });

	await vi.waitFor(() => expect(onerror).toHaveBeenCalledTimes(1));
	expect(listener).toHaveBeenCalledTimes(1);
	expect(listener).toHaveBeenCalledWith("patch", {
		streamToken: "token-1",
		result: { content: [{ type: "text", text: "partial" }] },
	});
	expect(String(onerror.mock.calls[0]?.[0])).toContain("Uncaught error in notification handler");
	expect(String(onerror.mock.calls[0]?.[0])).toContain("streamToken");
});
