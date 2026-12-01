/**
 * MCP OAuth Provider
 *
 * Implementation of the MCP SDK's OAuthClientProvider interface.
 * Handles OAuth client registration, token storage, and authorization redirection.
 */

import type { AddClientAuthentication, OAuthClientProvider } from "@modelcontextprotocol/sdk/client/auth.js";
import { UnauthorizedError } from "@modelcontextprotocol/sdk/client/auth.js";
import type {
	OAuthClientInformation,
	OAuthClientInformationFull,
	OAuthClientMetadata,
	OAuthTokens,
} from "@modelcontextprotocol/sdk/shared/auth.js";
import { throwIfAborted } from "./abort.ts";
import {
	clearAllCredentials,
	clearClientInfo,
	clearTokens,
	getAuthForUrl,
	type StoredClientInfo,
	type StoredTokens,
	updateClientInfo,
	updateCodeVerifier,
	updateOAuthState,
	updateTokens,
} from "./mcp-auth.ts";

/** Temporary authorization state belongs to one flow, never the credential cache. */
export interface McpOAuthFlowState {
	oauthState: string;
	codeVerifier?: string;
	signal: AbortSignal;
	clientInfo?: StoredClientInfo;
}

// Callback server configuration
const DEFAULT_OAUTH_CALLBACK_PORT = 19876;
const DEFAULT_OAUTH_CALLBACK_PATH = "/callback";

let configuredOAuthCallbackPort = DEFAULT_OAUTH_CALLBACK_PORT;

if (process.env.MCP_OAUTH_CALLBACK_PORT) {
	const parsedPort = Number.parseInt(process.env.MCP_OAUTH_CALLBACK_PORT, 10);
	if (Number.isInteger(parsedPort) && parsedPort > 0 && parsedPort <= 65535) {
		configuredOAuthCallbackPort = parsedPort;
	}
}

let oauthCallbackPort = configuredOAuthCallbackPort;
let oauthCallbackPath = DEFAULT_OAUTH_CALLBACK_PATH;

export function getConfiguredOAuthCallbackPort(): number {
	return configuredOAuthCallbackPort;
}

export function getOAuthCallbackPort(): number {
	return oauthCallbackPort;
}

export function setOAuthCallbackPort(port: number): void {
	oauthCallbackPort = port;
}

export function getOAuthCallbackPath(): string {
	return oauthCallbackPath;
}

export function setOAuthCallbackPath(path: string): void {
	oauthCallbackPath = path.startsWith("/") ? path : `/${path}`;
}

/** Configuration options for OAuth */
export interface McpOAuthConfig {
	grantType?: "authorization_code" | "client_credentials";
	clientId?: string;
	clientSecret?: string;
	scope?: string;
	redirectUri?: string;
	clientName?: string;
	clientUri?: string;
}

/** Callbacks for OAuth flow interactions */
export interface McpOAuthCallbacks {
	onRedirect: (url: URL) => void | Promise<void>;
}

/**
 * OAuth provider implementation for MCP servers.
 * Implements the OAuthClientProvider interface from the MCP SDK.
 */
export class McpOAuthProvider implements OAuthClientProvider {
	private readonly redirectUrlSnapshot: string | undefined;
	private flowClientInfo?: StoredClientInfo;
	private flowClientInfoLoaded = false;

	private serverName: string;
	private serverUrl: string;
	private config: McpOAuthConfig;
	private callbacks: McpOAuthCallbacks;
	private flowState: McpOAuthFlowState | undefined;

	constructor(
		serverName: string,
		serverUrl: string,
		config: McpOAuthConfig,
		callbacks: McpOAuthCallbacks,
		flowState?: McpOAuthFlowState,
	) {
		this.serverName = serverName;
		this.serverUrl = serverUrl;
		this.config = config;
		this.callbacks = callbacks;
		this.flowState = flowState;
		if (flowState) {
			const info = flowState.clientInfo;
			this.flowClientInfo =
				info?.clientSecretExpiresAt && info.clientSecretExpiresAt < Date.now() / 1000 ? undefined : info;
			this.flowClientInfoLoaded = true;
		}
		this.redirectUrlSnapshot =
			config.grantType === "client_credentials"
				? undefined
				: (config.redirectUri ?? `http://localhost:${getOAuthCallbackPort()}${getOAuthCallbackPath()}`);
	}

	private get usesClientCredentials(): boolean {
		return this.config.grantType === "client_credentials";
	}

	/**
	 * The redirect URL for OAuth callbacks.
	 * This must match the redirect_uri in client metadata.
	 */
	get redirectUrl(): string | undefined {
		return this.redirectUrlSnapshot;
	}

	/**
	 * Client metadata for dynamic registration.
	 * Describes this client to the OAuth authorization server.
	 */
	get clientMetadata(): OAuthClientMetadata {
		if (this.usesClientCredentials) {
			return {
				client_name: this.config.clientName ?? "lunR",
				...(this.config.clientUri ? { client_uri: this.config.clientUri } : {}),
				redirect_uris: [],
				grant_types: ["client_credentials"],
				token_endpoint_auth_method: this.config.clientSecret ? "client_secret_post" : "none",
			};
		}

		const redirectUrl = this.redirectUrl;
		if (!redirectUrl) {
			throw new Error("redirectUrl is required for authorization_code flow");
		}

		return {
			redirect_uris: [redirectUrl],
			client_name: this.config.clientName ?? "lunR",
			...(this.config.clientUri ? { client_uri: this.config.clientUri } : {}),
			grant_types: ["authorization_code", "refresh_token"],
			response_types: ["code"],
			token_endpoint_auth_method: this.config.clientSecret ? "client_secret_post" : "none",
			...(this.config.scope !== undefined ? { scope: this.config.scope } : {}),
		};
	}

	/**
	 * Get client information (for pre-registered or dynamically registered clients).
	 * Returns undefined if no client info exists or if the server URL has changed.
	 */
	async clientInformation(): Promise<OAuthClientInformation | undefined> {
		// Check config first (pre-registered client)
		if (this.config.clientId) {
			return {
				client_id: this.config.clientId,
				client_secret: this.config.clientSecret,
			};
		}

		// An active flow keeps the registration it started with even if another
		// session uses the same server name with a different endpoint.
		if (!this.flowState || !this.flowClientInfoLoaded) {
			const entry = await getAuthForUrl(this.serverName, this.serverUrl);
			throwIfAborted(this.flowState?.signal);
			const info = entry?.clientInfo;
			this.flowClientInfo =
				info?.clientSecretExpiresAt && info.clientSecretExpiresAt < Date.now() / 1000 ? undefined : info;
			this.flowClientInfoLoaded = true;
		}
		if (!this.flowClientInfo) return undefined;
		return {
			client_id: this.flowClientInfo.clientId,
			client_secret: this.flowClientInfo.clientSecret,
			// The SDK writes a registration without `issuer` back once, stamped, through
			// saveClientInformation(); returning the dates keeps them in that write.
			client_id_issued_at: this.flowClientInfo.clientIdIssuedAt,
			client_secret_expires_at: this.flowClientInfo.clientSecretExpiresAt,
			issuer: this.flowClientInfo.issuer,
		};
	}

	/**
	 * Save client information from dynamic registration.
	 */
	async saveClientInformation(info: OAuthClientInformationFull): Promise<void> {
		// A configured client stays in the server config. The SDK calls this to stamp it with its
		// issuer on each refresh; storing it would copy the configured secret into tokens.json.
		if (this.config.clientId) return;
		throwIfAborted(this.flowState?.signal);
		const redirectUris = info.redirect_uris ?? (this.redirectUrl ? [this.redirectUrl] : undefined);
		const clientInfo: StoredClientInfo = {
			clientId: info.client_id,
			clientSecret: info.client_secret,
			clientIdIssuedAt: info.client_id_issued_at,
			clientSecretExpiresAt: info.client_secret_expires_at,
			redirectUris,
			issuer: info.issuer,
		};
		if (this.flowState) {
			this.flowClientInfo = clientInfo;
			this.flowClientInfoLoaded = true;
		}
		updateClientInfo(this.serverName, clientInfo, this.serverUrl);
	}

	/**
	 * Get stored OAuth tokens.
	 * Returns undefined if no tokens exist or if the server URL has changed.
	 */
	async tokens(): Promise<OAuthTokens | undefined> {
		// Use getAuthForUrl to validate tokens are for the current server URL
		const entry = await getAuthForUrl(this.serverName, this.serverUrl);
		if (!entry?.tokens) return undefined;

		return {
			access_token: entry.tokens.accessToken,
			token_type: "Bearer",
			refresh_token: entry.tokens.refreshToken,
			expires_in: entry.tokens.expiresAt
				? Math.max(0, Math.floor(entry.tokens.expiresAt - Date.now() / 1000))
				: undefined,
			scope: entry.tokens.scope,
			issuer: entry.tokens.issuer,
		};
	}

	/**
	 * Save OAuth tokens.
	 */
	async saveTokens(tokens: OAuthTokens): Promise<void> {
		throwIfAborted(this.flowState?.signal);
		const storedTokens: StoredTokens = {
			accessToken: tokens.access_token,
			refreshToken: tokens.refresh_token,
			expiresAt: tokens.expires_in ? Date.now() / 1000 + tokens.expires_in : undefined,
			scope: tokens.scope,
			issuer: tokens.issuer,
		};
		// Keep the completed flow's registration with its tokens if another
		// same-name endpoint replaced the shared credential entry meanwhile.
		if (this.flowState && this.flowClientInfo) {
			updateClientInfo(this.serverName, this.flowClientInfo, this.serverUrl);
		}
		updateTokens(this.serverName, storedTokens, this.serverUrl);
	}

	/**
	 * Redirect the user to the authorization URL.
	 * This opens the browser for the user to authenticate.
	 *
	 * Throws UnauthorizedError when called without owned or legacy flow state.
	 * That path is reached when the SDK
	 * falls through from a failed refresh into a fresh authorization_code
	 * flow, which library hosts cannot complete in-process.
	 */
	async redirectToAuthorization(authorizationUrl: URL): Promise<void> {
		if (this.usesClientCredentials) {
			throw new Error("redirectToAuthorization is not used for client_credentials flow");
		}
		throwIfAborted(this.flowState?.signal);
		if (this.flowState) {
			await this.callbacks.onRedirect(authorizationUrl);
			return;
		}
		// No saved oauthState means we're on the post-refresh authorize fallback.
		const entry = await getAuthForUrl(this.serverName, this.serverUrl);
		if (!entry?.oauthState) {
			throw new UnauthorizedError(`Re-authentication required for MCP server: ${this.serverName}`);
		}
		// URL is passed to callback, not logged (may contain sensitive params)
		await this.callbacks.onRedirect(authorizationUrl);
	}

	/**
	 * Save the PKCE code verifier.
	 */
	async saveCodeVerifier(codeVerifier: string): Promise<void> {
		throwIfAborted(this.flowState?.signal);
		if (this.flowState) {
			this.flowState.codeVerifier = codeVerifier;
			return;
		}
		updateCodeVerifier(this.serverName, codeVerifier, this.serverUrl);
	}

	/**
	 * Get the stored PKCE code verifier.
	 * @throws Error if no code verifier is stored
	 */
	async codeVerifier(): Promise<string> {
		throwIfAborted(this.flowState?.signal);
		if (this.flowState) {
			if (!this.flowState.codeVerifier) throw new Error(`No code verifier saved for MCP server: ${this.serverName}`);
			return this.flowState.codeVerifier;
		}
		if (this.usesClientCredentials) {
			throw new Error("codeVerifier is not used for client_credentials flow");
		}
		const entry = await getAuthForUrl(this.serverName, this.serverUrl);
		if (!entry?.codeVerifier) {
			throw new Error(`No code verifier saved for MCP server: ${this.serverName}`);
		}
		return entry.codeVerifier;
	}

	/**
	 * Save the OAuth state parameter for CSRF protection.
	 */
	async saveState(state: string): Promise<void> {
		throwIfAborted(this.flowState?.signal);
		if (this.flowState) {
			this.flowState.oauthState = state;
			return;
		}
		updateOAuthState(this.serverName, state, this.serverUrl);
	}

	/**
	 * Get the stored OAuth state parameter.
	 * @throws UnauthorizedError if no flow is in progress (see redirectToAuthorization)
	 */
	async state(): Promise<string> {
		throwIfAborted(this.flowState?.signal);
		if (this.flowState) return this.flowState.oauthState;
		if (this.usesClientCredentials) {
			throw new Error("state is not used for client_credentials flow");
		}
		const entry = await getAuthForUrl(this.serverName, this.serverUrl);
		if (!entry?.oauthState) {
			throw new UnauthorizedError(`Re-authentication required for MCP server: ${this.serverName}`);
		}
		return entry.oauthState;
	}

	/**
	 * Invalidate credentials when authentication fails.
	 * Clears tokens, client info, or all credentials based on the type.
	 */
	async invalidateCredentials(type: "all" | "client" | "tokens"): Promise<void> {
		throwIfAborted(this.flowState?.signal);
		if (this.flowState && type !== "tokens") {
			this.flowClientInfo = undefined;
			this.flowClientInfoLoaded = true;
		}
		switch (type) {
			case "all":
				clearAllCredentials(this.serverName);
				break;
			case "client":
				clearClientInfo(this.serverName);
				break;
			case "tokens":
				clearTokens(this.serverName);
				break;
		}
	}

	/**
	 * Adds configured authorization-code scope without replacing the SDK's
	 * default token endpoint authentication behavior.
	 */
	addClientAuthentication: AddClientAuthentication = async (headers, params, _url, metadata) => {
		if (params.get("grant_type") === "authorization_code" && !params.has("scope") && this.config.scope) {
			params.set("scope", this.config.scope);
		}

		const clientInfo = await this.clientInformation();
		if (!clientInfo) {
			return;
		}

		const supportedMethods = metadata?.token_endpoint_auth_methods_supported ?? [];
		const hasClientSecret = clientInfo.client_secret !== undefined;
		let authMethod: "client_secret_basic" | "client_secret_post" | "none";

		if (supportedMethods.length === 0) {
			authMethod = hasClientSecret ? "client_secret_post" : "none";
		} else if (hasClientSecret && supportedMethods.includes("client_secret_basic")) {
			authMethod = "client_secret_basic";
		} else if (hasClientSecret && supportedMethods.includes("client_secret_post")) {
			authMethod = "client_secret_post";
		} else if (supportedMethods.includes("none")) {
			authMethod = "none";
		} else {
			authMethod = hasClientSecret ? "client_secret_post" : "none";
		}

		if (authMethod === "client_secret_basic") {
			if (!clientInfo.client_secret) {
				throw new Error("client_secret_basic authentication requires a client_secret");
			}
			headers.set(
				"Authorization",
				`Basic ${Buffer.from(`${clientInfo.client_id}:${clientInfo.client_secret}`).toString("base64")}`,
			);
			return;
		}

		if (!params.has("client_id")) {
			params.set("client_id", clientInfo.client_id);
		}
		if (authMethod === "client_secret_post" && clientInfo.client_secret && !params.has("client_secret")) {
			params.set("client_secret", clientInfo.client_secret);
		}
	};

	prepareTokenRequest(scope?: string): URLSearchParams | undefined {
		if (!this.usesClientCredentials) {
			return undefined;
		}

		const params = new URLSearchParams({ grant_type: "client_credentials" });
		const requestedScope = scope ?? this.config.scope;
		if (requestedScope) {
			params.set("scope", requestedScope);
		}
		return params;
	}
}

export { DEFAULT_OAUTH_CALLBACK_PORT, DEFAULT_OAUTH_CALLBACK_PATH };
