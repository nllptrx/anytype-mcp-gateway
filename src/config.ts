import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { isObject, originFromUrl } from "./util.js";
import type { AppConfig, GithubConfig, UserBackendConfig, UserConfig } from "./types.js";

const DEFAULT_PROTOCOL_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
export const DEFAULT_RESOURCE_NAME = "Anytype MCP";
export const DEFAULT_MAX_UPLOAD_BYTES = 5 * 1024 * 1024;
export const DEFAULT_GITHUB_AUTHORIZE_URL = "https://github.com/login/oauth/authorize";
export const DEFAULT_GITHUB_TOKEN_URL = "https://github.com/login/oauth/access_token";
export const DEFAULT_GITHUB_API_BASE_URL = "https://api.github.com";
export const DEFAULT_GITHUB_TIMEOUT_MS = 10_000;
/** GitHub username rule: alphanumerics and single inner hyphens, at most 39 chars. */
export const GITHUB_LOGIN_RE = /^[a-z\d](?:[a-z\d]|-(?=[a-z\d])){0,38}$/i;

export type ConfigEnv = Record<string, string | undefined>;

export function defaultConfigPath(): string {
  return process.env["GATEWAY_CONFIG_PATH"] ?? "./config.json";
}

export function loadConfig(path = defaultConfigPath()): AppConfig {
  const abs = resolve(path);
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(abs, "utf8"));
  } catch (err) {
    throw new Error(`Failed to read config at ${abs}: ${(err as Error).message}`);
  }
  return parseConfig(raw);
}

export function parseConfig(raw: unknown, env: ConfigEnv = process.env): AppConfig {
  if (!isObject(raw)) {
    throw new Error("Config must be a JSON object");
  }
  const github = parseGithub(raw["github"], env);
  const listenRaw = isObject(raw["listen"]) ? raw["listen"] : {};
  const host =
    typeof listenRaw["host"] === "string" ? listenRaw["host"] : "0.0.0.0";
  const port = Number(listenRaw["port"] ?? 8080);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error("listen.port must be an integer 0-65535");
  }

  const publicBaseUrl =
    typeof raw["publicBaseUrl"] === "string"
      ? raw["publicBaseUrl"].replace(/\/+$/, "")
      : "http://127.0.0.1:8080";
  if (!originFromUrl(publicBaseUrl)) {
    throw new Error("publicBaseUrl must be an absolute URL");
  }

  const allowedOrigins = Array.isArray(raw["allowedOrigins"])
    ? raw["allowedOrigins"].filter((item): item is string => typeof item === "string")
    : [publicBaseUrl];

  const usersRaw = raw["users"];
  if (!isObject(usersRaw) || Object.keys(usersRaw).length === 0) {
    throw new Error("config.users must be a non-empty object");
  }
  const users: Record<string, UserConfig> = {};
  for (const [id, value] of Object.entries(usersRaw)) {
    users[id] = parseUser(id, value, github !== null);
  }

  const adminRaw = raw["admin"];
  if (!isObject(adminRaw)) {
    throw new Error("config.admin is required");
  }
  const adminUsername =
    typeof adminRaw["username"] === "string" ? adminRaw["username"] : "";
  const adminHash =
    typeof adminRaw["passwordHash"] === "string" ? adminRaw["passwordHash"] : "";
  if (!adminUsername || !adminHash) {
    throw new Error("config.admin.username and passwordHash are required");
  }
  if (users[adminUsername]) {
    throw new Error(
      "config.admin.username must be distinct from regular MCP user ids",
    );
  }

  const oauthRaw = isObject(raw["oauth"]) ? raw["oauth"] : {};
  const versions = Array.isArray(raw["mcpProtocolVersions"])
    ? raw["mcpProtocolVersions"].filter((v): v is string => typeof v === "string")
    : DEFAULT_PROTOCOL_VERSIONS;

  const resourceName =
    typeof raw["resourceName"] === "string" && raw["resourceName"].trim()
      ? raw["resourceName"].trim()
      : DEFAULT_RESOURCE_NAME;

  return {
    listen: { host, port },
    publicBaseUrl,
    resourceName,
    allowedOrigins,
    dataDir: typeof raw["dataDir"] === "string" ? raw["dataDir"] : "./data",
    auditLogPath:
      typeof raw["auditLogPath"] === "string"
        ? raw["auditLogPath"]
        : "",
    accessTokenTtlSeconds: intOr(raw["accessTokenTtlSeconds"], 3600),
    refreshTokenTtlSeconds: intOr(raw["refreshTokenTtlSeconds"], 60 * 60 * 24 * 30),
    mcpSessionTtlSeconds: intOr(raw["mcpSessionTtlSeconds"], 60 * 60 * 24),
    adminSessionTtlSeconds: intOr(raw["adminSessionTtlSeconds"], 60 * 60 * 8),
    mcpProtocolVersions: versions.length > 0 ? versions : DEFAULT_PROTOCOL_VERSIONS,
    defaultMcpProtocolVersion:
      typeof raw["defaultMcpProtocolVersion"] === "string"
        ? raw["defaultMcpProtocolVersion"]
        : "2025-03-26",
    maxJsonBodyBytes: intOr(raw["maxJsonBodyBytes"], 1_000_000),
    maxUploadBytes: intOr(raw["maxUploadBytes"], DEFAULT_MAX_UPLOAD_BYTES),
    trustProxy: raw["trustProxy"] !== false,
    oauth: {
      allowUnregisteredLoopbackClients: oauthRaw["allowUnregisteredLoopbackClients"] !== false,
      authorizationCodeTtlSeconds: intOr(
        oauthRaw["authorizationCodeTtlSeconds"],
        120,
      ),
    },
    admin: { username: adminUsername, passwordHash: adminHash },
    users,
    github,
  };
}

function parseGithub(value: unknown, env: ConfigEnv): GithubConfig | null {
  const block = isObject(value) ? value : {};
  const clientId = env["GITHUB_CLIENT_ID"]?.trim() ?? "";
  const clientSecret = env["GITHUB_CLIENT_SECRET"]?.trim() ?? "";
  if (block["enabled"] === false || !clientId || !clientSecret) {
    return null;
  }
  const bootstrapAdmins: string[] = [];
  const bootstrapAdminIds: Record<string, string> = {};
  for (const entry of (env["GITHUB_BOOTSTRAP_ADMINS"] ?? "").split(",")) {
    const [rawLogin = "", rawId, ...rest] = entry.trim().split(":");
    const login = rawLogin.trim().toLowerCase();
    if (!login && rawId === undefined) {
      continue;
    }
    if (!GITHUB_LOGIN_RE.test(login) || rest.length > 0) {
      throw new Error(`GITHUB_BOOTSTRAP_ADMINS contains an invalid entry "${entry.trim()}" (expected login or login:numericId)`);
    }
    if (rawId !== undefined) {
      if (!/^[1-9]\d{0,15}$/.test(rawId.trim())) {
        throw new Error(`GITHUB_BOOTSTRAP_ADMINS entry "${entry.trim()}" has an invalid GitHub numeric id`);
      }
      const owner = Object.keys(bootstrapAdminIds).find(
        (other) => other !== login && bootstrapAdminIds[other] === rawId.trim(),
      );
      if (owner) {
        throw new Error(`GITHUB_BOOTSTRAP_ADMINS assigns GitHub id ${rawId.trim()} to both "${owner}" and "${login}"`);
      }
      bootstrapAdminIds[login] = rawId.trim();
    }
    if (!bootstrapAdmins.includes(login)) {
      bootstrapAdmins.push(login);
    }
  }
  const allowPasswordFallback = block["allowPasswordFallback"] !== false;
  if (!allowPasswordFallback && bootstrapAdmins.length === 0) {
    throw new Error(
      "github.allowPasswordFallback=false requires GITHUB_BOOTSTRAP_ADMINS, otherwise no administrator could sign in",
    );
  }
  return {
    clientId,
    clientSecret,
    bootstrapAdmins,
    bootstrapAdminIds,
    seedUsers: block["seedUsers"] !== false,
    allowPasswordFallback,
    authorizeUrl: githubUrl(
      "authorizeUrl",
      env["GITHUB_AUTHORIZE_URL"] ?? block["authorizeUrl"],
      DEFAULT_GITHUB_AUTHORIZE_URL,
    ),
    tokenUrl: githubUrl(
      "tokenUrl",
      env["GITHUB_TOKEN_URL"] ?? block["tokenUrl"],
      DEFAULT_GITHUB_TOKEN_URL,
    ),
    apiBaseUrl: githubUrl(
      "apiBaseUrl",
      env["GITHUB_API_BASE_URL"] ?? block["apiBaseUrl"],
      DEFAULT_GITHUB_API_BASE_URL,
    ).replace(/\/+$/, ""),
    timeoutMs: intOr(block["timeoutMs"], DEFAULT_GITHUB_TIMEOUT_MS),
  };
}

function githubUrl(name: string, value: unknown, fallback: string): string {
  if (typeof value !== "string" || !value.trim()) {
    return fallback;
  }
  const url = value.trim();
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new Error("not http(s)");
    }
  } catch {
    throw new Error(`github.${name} must be an absolute http(s) URL`);
  }
  return url;
}

function intOr(value: unknown, fallback: number): number {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

function parseUser(id: string, value: unknown, githubEnabled: boolean): UserConfig {
  if (!isObject(value)) {
    throw new Error(`users.${id} must be an object`);
  }
  if (!/^[a-zA-Z0-9._-]{1,64}$/.test(id)) {
    throw new Error(`invalid user id "${id}"`);
  }
  const passwordHash =
    typeof value["passwordHash"] === "string" ? value["passwordHash"] : "";
  if (!passwordHash && !githubEnabled) {
    throw new Error(`users.${id}.passwordHash is required`);
  }
  const apiTokenHashes = Array.isArray(value["apiTokenHashes"])
    ? value["apiTokenHashes"].filter((h): h is string => typeof h === "string")
    : [];
  return {
    passwordHash,
    apiTokenHashes,
    displayName: typeof value["displayName"] === "string" ? value["displayName"] : id,
    upstreamUrl: parseUpstreamUrl(id, value["upstreamUrl"]),
    backend: parseBackend(id, value["backend"]),
    spaceControl: parseSpaceControl(id, value),
  };
}

function parseUpstreamUrl(id: string, value: unknown): string | undefined {
  if (typeof value !== "string" || !value.trim()) {
    return undefined;
  }
  const url = value.trim();
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new Error("not http(s)");
    }
  } catch {
    throw new Error(`users.${id}.upstreamUrl must be an absolute http(s) URL`);
  }
  return url;
}

function parseSpaceControl(
  id: string,
  value: Record<string, unknown>,
): UserConfig["spaceControl"] {
  const nested = isObject(value["spaceControl"]) ? value["spaceControl"] : null;
  const url =
    (nested && typeof nested["url"] === "string" ? nested["url"] : undefined) ??
    (typeof value["spaceControlUrl"] === "string" ? value["spaceControlUrl"] : undefined);
  const token =
    (nested && typeof nested["token"] === "string" ? nested["token"] : undefined) ??
    (typeof value["spaceControlToken"] === "string"
      ? value["spaceControlToken"]
      : undefined);
  if (!url && !token) {
    return undefined;
  }
  if (!url || !token) {
    throw new Error(
      `users.${id}.spaceControl requires both url (or spaceControlUrl) and token (or spaceControlToken)`,
    );
  }
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new Error("not http(s)");
    }
  } catch {
    throw new Error(`users.${id}.spaceControl.url must be an absolute http(s) URL`);
  }
  const protectedRaw = nested?.["protectedSpaceIds"];
  const protectedSpaceIds = Array.isArray(protectedRaw)
    ? protectedRaw.filter((item): item is string => typeof item === "string" && item.length > 0)
    : undefined;
  return {
    url: url.replace(/\/+$/, ""),
    token,
    ...(protectedSpaceIds && protectedSpaceIds.length > 0
      ? { protectedSpaceIds }
      : {}),
  };
}

function parseBackend(id: string, value: unknown): UserBackendConfig {
  if (!isObject(value)) {
    throw new Error(`users.${id}.backend is required`);
  }
  const type = value["type"];
  const anytypeApiBaseUrl =
    typeof value["anytypeApiBaseUrl"] === "string"
      ? value["anytypeApiBaseUrl"]
      : undefined;
  const anytypeApiKey =
    typeof value["anytypeApiKey"] === "string" ? value["anytypeApiKey"] : undefined;
  if (type === "http") {
    const url = typeof value["url"] === "string" ? value["url"] : "";
    if (!url) {
      throw new Error(`users.${id}.backend.url is required for type=http`);
    }
    return {
      type: "http",
      url,
      authorization:
        typeof value["authorization"] === "string"
          ? value["authorization"]
          : undefined,
      anytypeApiBaseUrl,
      anytypeApiKey,
    };
  }
  if (type === "stdio") {
    const command = typeof value["command"] === "string" ? value["command"] : "";
    if (!command) {
      throw new Error(`users.${id}.backend.command is required for type=stdio`);
    }
    const env = isObject(value["env"])
      ? Object.fromEntries(
          Object.entries(value["env"]).filter(
            (entry): entry is [string, string] => typeof entry[1] === "string",
          ),
        )
      : undefined;
    const args = Array.isArray(value["args"])
      ? value["args"].filter((a): a is string => typeof a === "string")
      : [];
    return {
      type: "stdio",
      command,
      args,
      env,
      cwd: typeof value["cwd"] === "string" ? value["cwd"] : undefined,
      anytypeApiBaseUrl,
      anytypeApiKey,
    };
  }
  throw new Error(`users.${id}.backend.type must be "http" or "stdio"`);
}

export function resourceUrl(config: AppConfig): string {
  return `${config.publicBaseUrl}/mcp`;
}

export function issuerUrl(config: AppConfig): string {
  return config.publicBaseUrl;
}
