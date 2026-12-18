import { hashApiToken, pkceS256, randomToken, safeEqualString } from "./crypto.js";
import { DEFAULT_RESOURCE_NAME, issuerUrl, resourceUrl } from "./config.js";
import type { AppConfig } from "./types.js";
import type { Store } from "./store.js";
import { issueSessionTokens } from "./auth/tokens.js";

export function protectedResourceMetadata(config: AppConfig): Record<string, unknown> {
  const resource = resourceUrl(config);
  return {
    resource,
    resource_name: resourceName(config),
    authorization_servers: [issuerUrl(config)],
    bearer_methods_supported: ["header"],
    scopes_supported: ["mcp"],
    resource_documentation: `${config.publicBaseUrl}/login`,
  };
}

export function authorizationServerMetadata(
  config: AppConfig,
): Record<string, unknown> {
  const issuer = issuerUrl(config);
  return {
    issuer,
    authorization_endpoint: `${issuer}/authorize`,
    token_endpoint: `${issuer}/token`,
    registration_endpoint: `${issuer}/register`,
    revocation_endpoint: `${issuer}/revoke`,
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: [
      "none",
      "client_secret_post",
      "client_secret_basic",
    ],
    scopes_supported: ["mcp"],
    authorization_response_iss_parameter_supported: true,
    resource_indicators_supported: true,
  };
}

export function resourceName(config: AppConfig): string {
  return config.resourceName?.trim() || DEFAULT_RESOURCE_NAME;
}

export function wwwAuthenticate(config: AppConfig, error?: string): string {
  const metadata = `${config.publicBaseUrl}/.well-known/oauth-protected-resource`;
  const realm = resourceName(config).replaceAll(/["\\]/g, "");
  const parts = [
    `Bearer realm="${realm}"`,
    `resource_metadata="${metadata}"`,
    `scope="mcp"`,
  ];
  if (error) {
    parts.splice(1, 0, `error="${error}"`);
  }
  return parts.join(", ");
}

export function isLoopbackRedirect(uri: string): boolean {
  try {
    const url = new URL(uri);
    if (url.protocol === "http:" || url.protocol === "https:") {
      return (
        url.hostname === "127.0.0.1" ||
        url.hostname === "localhost" ||
        url.hostname === "[::1]" ||
        url.hostname === "::1"
      );
    }
    if (url.protocol === "https:" && url.hostname === "localhost") {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

export function isPrivateUseRedirect(uri: string): boolean {
  try {
    const url = new URL(uri);
    if (url.protocol === "http:" || url.protocol === "https:") {
      return false;
    }
    return /^[a-z][a-z0-9+.-]*:$/i.test(url.protocol);
  } catch {
    return false;
  }
}

export function redirectAllowed(
  config: AppConfig,
  store: Store,
  clientId: string,
  redirectUri: string,
): boolean {
  const client = store.getOauthClient(clientId);
  if (client) {
    return client.redirectUris.includes(redirectUri);
  }
  if (!config.oauth.allowUnregisteredLoopbackClients) {
    return false;
  }
  return isLoopbackRedirect(redirectUri) || isPrivateUseRedirect(redirectUri);
}

export function registerClient(
  store: Store,
  input: {
    clientName?: string;
    redirectUris: string[];
    tokenEndpointAuthMethod?: string;
  },
): { client_id: string; client_secret?: string; redirect_uris: string[] } {
  const clientId = randomToken();
  const confidential = input.tokenEndpointAuthMethod === "client_secret_post";
  const secret = confidential ? randomToken() : undefined;
  store.putOauthClient({
    clientId,
    clientSecretHash: secret ? hashApiToken(secret) : null,
    clientName: input.clientName ?? "MCP Client",
    redirectUris: input.redirectUris,
  });
  return {
    client_id: clientId,
    ...(secret ? { client_secret: secret } : {}),
    redirect_uris: input.redirectUris,
  };
}

export function issueAuthorizationCode(
  store: Store,
  config: AppConfig,
  input: {
    userId: string;
    sessionId: string | null;
    clientId: string;
    redirectUri: string;
    codeChallenge: string;
    codeChallengeMethod: string;
    resource: string | null;
    scope: string | null;
  },
): string {
  if (input.codeChallengeMethod !== "S256") {
    throw new Error("code_challenge_method must be S256");
  }
  const code = randomToken();
  store.putOauthCode({
    code,
    userId: input.userId,
    sessionId: input.sessionId,
    clientId: input.clientId,
    redirectUri: input.redirectUri,
    codeChallenge: input.codeChallenge,
    codeChallengeMethod: input.codeChallengeMethod,
    resource: input.resource,
    scope: input.scope,
    expiresAt: Date.now() + config.oauth.authorizationCodeTtlSeconds * 1000,
  });
  return code;
}

export function exchangeAuthorizationCode(
  store: Store,
  config: AppConfig,
  input: {
    code: string;
    redirectUri: string;
    clientId: string;
    codeVerifier: string;
    resource?: string | null;
  },
): ReturnType<typeof issueSessionTokens> {
  const row = store.consumeOauthCode(input.code);
  if (!row) {
    throw new Error("invalid_grant");
  }
  if (row.clientId !== input.clientId) {
    throw new Error("invalid_grant");
  }
  if (row.redirectUri !== input.redirectUri) {
    throw new Error("invalid_grant");
  }
  if (row.resource && input.resource && row.resource !== input.resource) {
    throw new Error("invalid_target");
  }
  const expected = pkceS256(input.codeVerifier);
  if (!safeEqualString(expected, row.codeChallenge)) {
    throw new Error("invalid_grant");
  }
  return issueSessionTokens(store, config, {
    userId: row.userId,
    kind: "oauth",
    sessionId: row.sessionId ?? undefined,
  });
}
