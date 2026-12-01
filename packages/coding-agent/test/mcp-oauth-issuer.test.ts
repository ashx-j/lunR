import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { auth } from "@modelcontextprotocol/sdk/client/auth.js";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { getAuthEntry, updateClientInfo, updateTokens } from "../src/builtin-extensions/pi-mcp-adapter/mcp-auth.ts";
import { McpOAuthProvider } from "../src/builtin-extensions/pi-mcp-adapter/mcp-oauth-provider.ts";

const serverUrl = "https://mcp.example/mcp";
let dir: string;

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "mcp-oauth-issuer-"));
	vi.stubEnv("MCP_OAUTH_DIR", dir);
	vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
	rmSync(dir, { recursive: true, force: true });
});

/** Fake fetch for an MCP server whose metadata names `authorizationServer()`, and for the authorization servers; records token requests. */
function fakeServers(authorizationServer: () => string, tokenRequests: Array<{ url: string; body: string }> = []) {
	const json = (body: object) =>
		new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });
	return async (input: string | URL | Request, init?: RequestInit) => {
		const url = new URL(input instanceof Request ? input.url : input);
		if (url.pathname.includes("oauth-protected-resource")) {
			return json({ resource: serverUrl, authorization_servers: [authorizationServer()] });
		}
		if (url.pathname.includes("oauth-authorization-server")) {
			return json({
				issuer: url.origin,
				authorization_endpoint: `${url.origin}/authorize`,
				token_endpoint: `${url.origin}/token`,
				registration_endpoint: `${url.origin}/register`,
				response_types_supported: ["code"],
				code_challenge_methods_supported: ["S256"],
			});
		}
		if (url.pathname === "/token") {
			tokenRequests.push({ url: url.href, body: String(init?.body) });
			return json({ access_token: "fresh", token_type: "Bearer", refresh_token: "refresh-a", expires_in: 3600 });
		}
		if (url.pathname === "/register") return json({ client_id: `client-${url.hostname}`, redirect_uris: [] });
		return new Response("not found", { status: 404 });
	};
}

// The SDK stamps saved credentials with the authorization server that issued them and refuses to
// send them to another one. That only works if the provider stores and returns the stamp.
it("does not send a refresh token to an authorization server that did not issue it", async () => {
	let authorizationServer = "https://as-a.example";
	const tokenRequests: Array<{ url: string; body: string }> = [];
	const fetchFn = fakeServers(() => authorizationServer, tokenRequests);

	updateClientInfo("srv", { clientId: "client-a" }, serverUrl);
	updateTokens("srv", { accessToken: "old", refreshToken: "refresh-a" }, serverUrl);
	const provider = new McpOAuthProvider("srv", serverUrl, {}, { onRedirect: () => {} });

	// First refresh at server A binds the stored credentials to A.
	await expect(auth(provider, { serverUrl, fetchFn })).resolves.toBe("AUTHORIZED");
	expect(tokenRequests.map((request) => new URL(request.url).hostname)).toEqual(["as-a.example"]);

	// The MCP server now names server B: the refresh token must not reach it.
	authorizationServer = "https://as-b.example";
	await auth(provider, { serverUrl, fetchFn }).catch(() => undefined);
	expect(tokenRequests.filter((request) => request.url.startsWith("https://as-b.example"))).toEqual([]);
});

// The SDK also stamps a configured client on each refresh, through saveClientInformation().
it("keeps a configured client secret out of the token file", async () => {
	updateTokens("srv", { accessToken: "old", refreshToken: "refresh-a" }, serverUrl);
	const config = { clientId: "cfg-id", clientSecret: "cfg-secret" };
	const provider = new McpOAuthProvider("srv", serverUrl, config, { onRedirect: () => {} });

	const fetchFn = fakeServers(() => "https://as-a.example");
	await expect(auth(provider, { serverUrl, fetchFn })).resolves.toBe("AUTHORIZED");
	expect(getAuthEntry("srv")?.clientInfo).toBeUndefined();
});
