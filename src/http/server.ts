import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { AuditLogger } from "../audit.js";
import {
  authenticateAdminPassword,
  authenticateUserPassword,
  issueSessionTokens,
  refreshSessionTokens,
  resolveBearer,
  type Principal,
} from "../auth/tokens.js";
import type { AppConfig, SpaceInfo } from "../types.js";
import { Store } from "../store.js";
import { McpRouter } from "../mcp/router.js";
import {
  authorizationServerMetadata,
  exchangeAuthorizationCode,
  issueAuthorizationCode,
  protectedResourceMetadata,
  redirectAllowed,
  registerClient,
  wwwAuthenticate,
} from "../oauth.js";
import { BotProfileStore, defaultBotIcon } from "../profiles/bot.js";
import {
  joinSpace,
  leaveSpace,
  listSpaces,
  SpaceControlError,
} from "../spaces/client.js";
import { assertSpaceId, InviteParseError } from "../spaces/invite.js";
import {
  friendlySpaceActionError,
  spacesListEmptyMessage,
} from "../spaces/messages.js";
import {
  adminEventsPage,
  authorizePage,
  dashboardPage,
  loginPage,
  mapEventRow,
} from "../ui/html.js";
import {
  clientIp,
  formatByteSize,
  forwardedProto,
  header,
  parseCookies,
} from "../util.js";
import { BodyLimitError, parseForm, parseJsonBody, readBody } from "./body.js";
import { ADMIN_COOKIE, USER_COOKIE, clearCookie, setCookie } from "./cookies.js";
import { parseMultipart } from "./multipart.js";
import { RateLimiter } from "./rate-limit.js";
import { sendPublicFile } from "./static.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = join(HERE, "..", "..", "public");

export type Gateway = {
  url: string;
  port: number;
  close: () => Promise<void>;
  config: AppConfig;
  store: Store;
  audit: AuditLogger;
  profiles: BotProfileStore;
};

type Ctx = {
  config: AppConfig;
  store: Store;
  audit: AuditLogger;
  profiles: BotProfileStore;
  mcp: McpRouter;
  loginLimiter: RateLimiter;
  req: IncomingMessage;
  res: ServerResponse;
  url: URL;
  ip: string | null;
  secure: boolean;
};

export async function startGateway(
  config: AppConfig,
  listen: { host?: string; port?: number } = {},
): Promise<Gateway> {
  const store = await Store.open(config.dataDir);
  const auditPath = config.auditLogPath || join(config.dataDir, "audit.jsonl");
  const audit = new AuditLogger(store, auditPath);
  const profiles = new BotProfileStore(config.dataDir, config);
  const mcp = new McpRouter(config, store, audit, profiles);
  const loginLimiter = new RateLimiter(20, 15 * 60 * 1000);
  const sweep = setInterval(() => store.sweepExpired(), 60_000);
  sweep.unref();

  const server = createServer((req, res) => {
    void handle(req, res, { config, store, audit, profiles, mcp, loginLimiter }).catch((err) => {
      if (!res.headersSent) {
        res.writeHead(500, { "content-type": "application/json" });
      }
      res.end(JSON.stringify({ error: "internal_error", message: (err as Error).message }));
    });
  });

  const host = listen.host ?? config.listen.host;
  const port = listen.port ?? config.listen.port;
  await new Promise<void>((resolve) => server.listen(port, host, resolve));
  const address = server.address();
  const bound =
    address && typeof address === "object" ? address.port : port;
  const url = `http://127.0.0.1:${bound}`;

  return {
    url,
    port: bound,
    config,
    store,
    audit,
    profiles,
    close: async () => {
      clearInterval(sweep);
      mcp.close();
      await new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve())),
      );
      store.close();
    },
  };
}

async function handle(
  req: IncomingMessage,
  res: ServerResponse,
  deps: {
    config: AppConfig;
    store: Store;
    audit: AuditLogger;
    profiles: BotProfileStore;
    mcp: McpRouter;
    loginLimiter: RateLimiter;
  },
): Promise<void> {
  const host = header(req, "host") ?? "127.0.0.1";
  const url = new URL(req.url ?? "/", `http://${host}`);
  const ip = clientIp(req, deps.config.trustProxy);
  const proto =
    forwardedProto(req, deps.config.trustProxy) ??
    (deps.config.publicBaseUrl.startsWith("https:") ? "https" : "http");
  const ctx: Ctx = {
    ...deps,
    req,
    res,
    url,
    ip,
    secure: proto === "https",
  };

  applyCors(ctx);
  if (req.method === "OPTIONS") {
    res.writeHead(204);
    res.end();
    return;
  }

  const path = url.pathname;
  const method = req.method ?? "GET";

  if (method === "GET" && (path === "/favicon.svg" || path === "/favicon.png" || path === "/favicon.ico" || path.startsWith("/assets/"))) {
    if (sendPublicFile(PUBLIC_DIR, path, res, req)) {
      return;
    }
  }

  if (method === "GET" && path === "/health") {
    json(res, 200, { status: "ok" });
    return;
  }

  if (method === "GET" && (path === "/.well-known/oauth-protected-resource" || path === "/.well-known/oauth-protected-resource/mcp")) {
    json(res, 200, protectedResourceMetadata(deps.config));
    return;
  }
  if (method === "GET" && path === "/.well-known/oauth-authorization-server") {
    json(res, 200, authorizationServerMetadata(deps.config));
    return;
  }

  if (path === "/mcp") {
    await handleMcp(ctx);
    return;
  }

  if (path === "/login" && method === "GET") {
    html(res, 200, loginPage({ action: "/login" }));
    return;
  }
  if (path === "/login" && method === "POST") {
    await handleUserLogin(ctx, "html");
    return;
  }
  if (path === "/auth/login" && method === "POST") {
    await handleUserLogin(ctx, "json");
    return;
  }
  if (path === "/auth/refresh" && method === "POST") {
    await handleRefresh(ctx);
    return;
  }
  if (path === "/auth/logout" && method === "POST") {
    await handleLogout(ctx);
    return;
  }
  if (path === "/auth/sessions" && method === "GET") {
    await handleListSessions(ctx);
    return;
  }
  const sessionRevoke = /^\/auth\/sessions\/([^/]+)(?:\/revoke)?$/.exec(path);
  if (sessionRevoke && (method === "DELETE" || method === "POST")) {
    await handleRevokeSession(ctx, decodeURIComponent(sessionRevoke[1] ?? ""));
    return;
  }

  if (path === "/register" && method === "POST") {
    await handleRegister(ctx);
    return;
  }
  if (path === "/authorize") {
    await handleAuthorize(ctx);
    return;
  }
  if (path === "/token" && method === "POST") {
    await handleToken(ctx);
    return;
  }
  if (path === "/revoke" && method === "POST") {
    await handleRevokeToken(ctx);
    return;
  }

  if (path === "/api/bot-profile" && method === "GET") {
    await handleGetProfile(ctx);
    return;
  }
  if (path === "/api/bot-profile" && (method === "PUT" || method === "POST")) {
    await handlePutProfile(ctx);
    return;
  }
  if (path === "/api/bot-profile/reset-name" && method === "POST") {
    await handleResetName(ctx);
    return;
  }
  if (path === "/api/bot-profile/icon" && method === "GET") {
    await handleGetIcon(ctx);
    return;
  }
  if (path === "/api/bot-profile/icon" && method === "POST") {
    await handlePostIcon(ctx);
    return;
  }
  if (path === "/api/bot-profile/icon" && method === "DELETE") {
    await handleClearIcon(ctx);
    return;
  }
  if (path === "/api/bot-profile/icon/reset" && method === "POST") {
    await handleClearIcon(ctx);
    return;
  }
  if (path === "/api/spaces" && method === "GET") {
    await handleListSpaces(ctx);
    return;
  }
  if (path === "/api/spaces/join" && method === "POST") {
    await handleJoinSpace(ctx);
    return;
  }
  const spaceLeave = /^\/api\/spaces\/([^/]+)(?:\/leave)?$/.exec(path);
  if (spaceLeave && (method === "DELETE" || method === "POST")) {
    await handleLeaveSpace(ctx, decodeURIComponent(spaceLeave[1] ?? ""));
    return;
  }

  if (path === "/admin/login" && method === "GET") {
    html(res, 200, loginPage({ action: "/admin/login", admin: true }));
    return;
  }
  if (path === "/admin/login" && method === "POST") {
    await handleAdminLogin(ctx);
    return;
  }
  if (path === "/admin/logout" && method === "POST") {
    await handleAdminLogout(ctx);
    return;
  }
  if (path === "/admin" && method === "GET") {
    await handleAdminPage(ctx);
    return;
  }
  if (path === "/admin/api/events" && method === "GET") {
    await handleAdminEventsApi(ctx);
    return;
  }

  if ((path === "/" || path === "/spaces") && method === "GET") {
    await handleHome(ctx);
    return;
  }

  json(res, 404, { error: "not_found" });
}

async function handleMcp(ctx: Ctx): Promise<void> {
  // Authenticate here (instead of requireUser) so a 401 is audited before the
  // response is sent and clients/tests never observe the response first.
  const token = parseBearer(ctx.req);
  const resolved = token ? resolveBearer(ctx.store, ctx.config, token) : "invalid";
  if (!token || resolved === "invalid" || resolved === "expired") {
    await auditMcpAuthFailure(ctx);
    unauthorized(ctx, token ? "invalid_token" : "missing_token");
    return;
  }
  const principal = resolved;
  const method = ctx.req.method ?? "GET";
  if (method === "POST") {
    const body = await readBody(ctx.req, ctx.config.maxJsonBodyBytes).catch(bodyError(ctx.res));
    if (!body) {
      return;
    }
    await ctx.mcp.handlePost(ctx.req, ctx.res, principal, body);
    return;
  }
  if (method === "GET") {
    await ctx.mcp.handleGet(ctx.req, ctx.res, principal);
    return;
  }
  if (method === "DELETE") {
    await ctx.mcp.handleDelete(ctx.req, ctx.res, principal);
    return;
  }
  ctx.res.writeHead(405, { allow: "GET, POST, DELETE, OPTIONS" });
  ctx.res.end();
}

async function handleUserLogin(ctx: Ctx, mode: "html" | "json"): Promise<void> {
  if (!ctx.loginLimiter.allow(`user:${ctx.ip ?? "unknown"}`)) {
    if (mode === "html") {
      html(ctx.res, 429, loginPage({ action: "/login", error: "Too many attempts. Try again later." }));
    } else {
      json(ctx.res, 429, { error: "rate_limited" });
    }
    return;
  }
  const creds = await readCredentials(ctx);
  if (!creds) {
    return;
  }
  const ok = await authenticateUserPassword(ctx.config, creds.username, creds.password);
  if (!ok) {
    await ctx.audit.record({
      ts: Date.now(),
      userId: creds.username,
      type: "auth.login",
      actionClass: "auth",
      status: "401",
      ip: ctx.ip,
      detail: "invalid credentials",
    });
    if (mode === "html") {
      html(ctx.res, 401, loginPage({ action: "/login", error: "Invalid username or password." }));
    } else {
      json(ctx.res, 401, { error: "invalid_credentials" });
    }
    return;
  }
  const tokens = issueSessionTokens(ctx.store, ctx.config, {
    userId: creds.username,
    kind: "login",
    userAgent: header(ctx.req, "user-agent"),
    ip: ctx.ip,
  });
  await ctx.audit.record({
    ts: Date.now(),
    userId: creds.username,
    sessionId: tokens.sessionId,
    type: "auth.login",
    actionClass: "auth",
    status: "200",
    ip: ctx.ip,
  });
  setCookie(ctx.res, USER_COOKIE, tokens.accessToken, {
    maxAge: ctx.config.accessTokenTtlSeconds,
    secure: ctx.secure,
  });
  if (mode === "json") {
    json(ctx.res, 200, {
      access_token: tokens.accessToken,
      refresh_token: tokens.refreshToken,
      expires_in: tokens.expiresIn,
      token_type: "Bearer",
      session_id: tokens.sessionId,
    });
    return;
  }
  if (creds.next?.startsWith("/authorize")) {
    redirect(ctx.res, creds.next);
    return;
  }
  const profile = await ctx.profiles.get(creds.username);
  html(
    ctx.res,
    200,
    dashboardPage({
      userId: creds.username,
      profile,
      sessions: ctx.store.listAuthSessions(creds.username),
      issued: {
        accessToken: tokens.accessToken,
        refreshToken: tokens.refreshToken,
        expiresIn: tokens.expiresIn,
        sessionId: tokens.sessionId,
      },
      mcpUrl: `${ctx.config.publicBaseUrl}/mcp`,
      maxUploadBytes: ctx.config.maxUploadBytes,
      spaces: await loadSpaces(ctx, creds.username),
    }),
  );
}

async function handleRefresh(ctx: Ctx): Promise<void> {
  const body = await readJsonOrForm(ctx);
  if (!body) {
    return;
  }
  const token =
    str(body["refresh_token"]) ?? str(body["refreshToken"]);
  if (!token) {
    json(ctx.res, 400, { error: "invalid_request" });
    return;
  }
  const result = refreshSessionTokens(ctx.store, ctx.config, token);
  if ("error" in result) {
    await ctx.audit.record({
      ts: Date.now(),
      type: "auth.refresh",
      actionClass: "auth",
      status: "401",
      ip: ctx.ip,
      detail: result.error,
    });
    json(ctx.res, 401, {
      error: result.error === "reuse" ? "invalid_grant" : "invalid_grant",
      error_description:
        result.error === "reuse"
          ? "refresh token reuse detected"
          : "invalid refresh token",
    });
    return;
  }
  await ctx.audit.record({
    ts: Date.now(),
    userId: ctx.store.getAuthSession(result.sessionId)?.userId ?? null,
    sessionId: result.sessionId,
    type: "auth.refresh",
    actionClass: "auth",
    status: "200",
    ip: ctx.ip,
  });
  setCookie(ctx.res, USER_COOKIE, result.accessToken, {
    maxAge: result.expiresIn,
    secure: ctx.secure,
  });
  json(ctx.res, 200, {
    access_token: result.accessToken,
    refresh_token: result.refreshToken,
    expires_in: result.expiresIn,
    token_type: "Bearer",
    session_id: result.sessionId,
  });
}

async function handleLogout(ctx: Ctx): Promise<void> {
  const principal = await requireUser(ctx, { json: wantsJson(ctx) });
  if (!principal) {
    return;
  }
  ctx.store.revokeAuthSession(principal.sessionId);
  await ctx.audit.record({
    ts: Date.now(),
    userId: principal.userId,
    sessionId: principal.sessionId,
    type: "auth.logout",
    actionClass: "auth",
    status: "200",
    ip: ctx.ip,
  });
  clearCookie(ctx.res, USER_COOKIE, ctx.secure);
  if (wantsJson(ctx) || header(ctx.req, "content-type")?.includes("application/json")) {
    json(ctx.res, 200, { ok: true });
    return;
  }
  redirect(ctx.res, "/login");
}

async function handleListSessions(ctx: Ctx): Promise<void> {
  const principal = await requireUser(ctx, { json: true });
  if (!principal) {
    return;
  }
  json(
    ctx.res,
    200,
    ctx.store.listAuthSessions(principal.userId).map((s) => ({
      id: s.id,
      kind: s.kind,
      created_at: s.createdAt,
      expires_at: s.expiresAt,
      last_seen_at: s.lastSeenAt,
    })),
  );
}

async function handleRevokeSession(ctx: Ctx, id: string): Promise<void> {
  const principal = await requireUser(ctx, { json: wantsJson(ctx) });
  if (!principal) {
    return;
  }
  const session = ctx.store.getAuthSession(id);
  if (!session || session.userId !== principal.userId) {
    json(ctx.res, 404, { error: "not_found" });
    return;
  }
  ctx.store.revokeAuthSession(id);
  if (id === principal.sessionId) {
    clearCookie(ctx.res, USER_COOKIE, ctx.secure);
  }
  if (wantsJson(ctx) || ctx.req.method === "DELETE") {
    json(ctx.res, 200, { ok: true });
    return;
  }
  redirect(ctx.res, "/");
}

async function handleRegister(ctx: Ctx): Promise<void> {
  const body = await readJsonOrForm(ctx);
  if (!body) {
    return;
  }
  const redirectUris = Array.isArray(body["redirect_uris"])
    ? body["redirect_uris"].filter((u): u is string => typeof u === "string")
    : str(body["redirect_uris"])
      ? [String(body["redirect_uris"])]
      : [];
  if (redirectUris.length === 0) {
    json(ctx.res, 400, { error: "invalid_client_metadata" });
    return;
  }
  const created = registerClient(ctx.store, {
    clientName: str(body["client_name"]),
    redirectUris,
    tokenEndpointAuthMethod: str(body["token_endpoint_auth_method"]),
  });
  json(ctx.res, 201, created);
}

async function handleAuthorize(ctx: Ctx): Promise<void> {
  const q = ctx.url.searchParams;
  const clientId = q.get("client_id") ?? "";
  const redirectUri = q.get("redirect_uri") ?? "";
  const responseType = q.get("response_type") ?? "";
  const challenge = q.get("code_challenge") ?? "";
  const method = q.get("code_challenge_method") ?? "";
  const state = q.get("state");
  const resource = q.get("resource");
  const scope = q.get("scope");
  if (responseType !== "code") {
    json(ctx.res, 400, { error: "unsupported_response_type" });
    return;
  }
  if (!clientId || !redirectUri || !challenge || method !== "S256") {
    json(ctx.res, 400, { error: "invalid_request" });
    return;
  }
  if (!redirectAllowed(ctx.config, ctx.store, clientId, redirectUri)) {
    json(ctx.res, 400, { error: "invalid_request", error_description: "redirect_uri not allowed" });
    return;
  }

  const principal = resolveUser(ctx);
  if (ctx.req.method === "GET" && !principal) {
    html(
      ctx.res,
      200,
      loginPage({
        action: "/login",
        next: `/authorize?${ctx.url.searchParams.toString()}`,
        hint: "Sign in to authorize this MCP client.",
      }),
    );
    return;
  }
  if (!principal) {
    json(ctx.res, 401, { error: "login_required" });
    return;
  }
  if (ctx.req.method === "GET") {
    html(
      ctx.res,
      200,
      authorizePage({
        clientId,
        redirectUri,
        state: state ?? undefined,
        query: ctx.url.searchParams.toString(),
        userId: principal.userId,
      }),
    );
    return;
  }
  const form = await readJsonOrForm(ctx);
  if (!form) {
    return;
  }
  if (str(form["consent"]) === "deny") {
    const dest = new URL(redirectUri);
    dest.searchParams.set("error", "access_denied");
    dest.searchParams.set("iss", ctx.config.publicBaseUrl);
    if (state) {
      dest.searchParams.set("state", state);
    }
    redirect(ctx.res, dest.toString());
    return;
  }
  const code = issueAuthorizationCode(ctx.store, ctx.config, {
    userId: principal.userId,
    sessionId: principal.sessionId,
    clientId,
    redirectUri,
    codeChallenge: challenge,
    codeChallengeMethod: method,
    resource,
    scope,
  });
  const dest = new URL(redirectUri);
  dest.searchParams.set("code", code);
  dest.searchParams.set("iss", ctx.config.publicBaseUrl);
  if (state) {
    dest.searchParams.set("state", state);
  }
  redirect(ctx.res, dest.toString());
}

async function handleToken(ctx: Ctx): Promise<void> {
  const body = await readJsonOrForm(ctx);
  if (!body) {
    return;
  }
  const grant = str(body["grant_type"]);
  const clientId = str(body["client_id"]) ?? "";
  if (grant === "authorization_code") {
    try {
      const tokens = exchangeAuthorizationCode(ctx.store, ctx.config, {
        code: str(body["code"]) ?? "",
        redirectUri: str(body["redirect_uri"]) ?? "",
        clientId,
        codeVerifier: str(body["code_verifier"]) ?? "",
        resource: str(body["resource"]),
      });
      json(ctx.res, 200, {
        access_token: tokens.accessToken,
        refresh_token: tokens.refreshToken,
        expires_in: tokens.expiresIn,
        token_type: "Bearer",
        scope: "mcp",
      });
    } catch (err) {
      json(ctx.res, 400, { error: (err as Error).message || "invalid_grant" });
    }
    return;
  }
  if (grant === "refresh_token") {
    const result = refreshSessionTokens(
      ctx.store,
      ctx.config,
      str(body["refresh_token"]) ?? "",
    );
    if ("error" in result) {
      json(ctx.res, 400, { error: "invalid_grant" });
      return;
    }
    json(ctx.res, 200, {
      access_token: result.accessToken,
      refresh_token: result.refreshToken,
      expires_in: result.expiresIn,
      token_type: "Bearer",
      scope: "mcp",
    });
    return;
  }
  json(ctx.res, 400, { error: "unsupported_grant_type" });
}

async function handleRevokeToken(ctx: Ctx): Promise<void> {
  const body = await readJsonOrForm(ctx);
  if (!body) {
    return;
  }
  const token = str(body["token"]);
  if (token) {
    const access = ctx.store.getAccessToken(token);
    if (access) {
      ctx.store.revokeAuthSession(access.sessionId);
    } else {
      const refresh = ctx.store.getRefreshToken(token);
      if (refresh) {
        ctx.store.revokeAuthSession(refresh.sessionId);
      }
    }
  }
  ctx.res.writeHead(200);
  ctx.res.end();
}

async function handleHome(ctx: Ctx): Promise<void> {
  const principal = resolveUser(ctx);
  if (!principal) {
    redirect(ctx.res, "/login");
    return;
  }
  const profile = await ctx.profiles.get(principal.userId);
  html(
    ctx.res,
    200,
    dashboardPage({
      userId: principal.userId,
      profile,
      sessions: ctx.store.listAuthSessions(principal.userId),
      mcpUrl: `${ctx.config.publicBaseUrl}/mcp`,
      maxUploadBytes: ctx.config.maxUploadBytes,
      message: ctx.url.searchParams.get("message") ?? undefined,
      error: ctx.url.searchParams.get("error") ?? undefined,
      spaces: await loadSpaces(ctx, principal.userId),
    }),
  );
}

async function handleListSpaces(ctx: Ctx): Promise<void> {
  const principal = await requireUser(ctx, { json: true });
  if (!principal) {
    return;
  }
  const control = ctx.config.users[principal.userId]?.spaceControl;
  if (!control) {
    json(ctx.res, 200, { configured: false, spaces: [] });
    return;
  }
  try {
    const spaces = await listSpaces(control);
    json(ctx.res, 200, {
      configured: true,
      spaces,
      ...(spaces.length === 0 ? { message: spacesListEmptyMessage(null) } : {}),
    });
  } catch (err) {
    json(ctx.res, 200, {
      configured: true,
      spaces: [],
      message: spacesListEmptyMessage((err as Error).message),
    });
  }
}

async function handleJoinSpace(ctx: Ctx): Promise<void> {
  const principal = await requireUser(ctx, { json: wantsJson(ctx) });
  if (!principal) {
    return;
  }
  const body = await readJsonOrForm(ctx);
  if (!body) {
    return;
  }
  const invite = str(body["invite"]) ?? str(body["inviteUrl"]) ?? str(body["url"]);
  const control = ctx.config.users[principal.userId]?.spaceControl;
  if (!control) {
    json(ctx.res, 503, { error: "space_control_unconfigured" });
    return;
  }
  const started = Date.now();
  try {
    if (!invite) {
      throw new InviteParseError("invite link is required");
    }
    const result = await joinSpace(control, invite);
    await ctx.audit.record({
      ts: Date.now(),
      userId: principal.userId,
      sessionId: principal.sessionId,
      type: "spaces.join",
      actionClass: "write",
      method: "spaces.join",
      spaceId: result.spaceId,
      status: result.status === "pending" ? "202" : "200",
      latencyMs: Date.now() - started,
      ip: ctx.ip,
      detail: result.status,
    });
    if (wantsJson(ctx) || header(ctx.req, "content-type")?.includes("application/json")) {
      json(ctx.res, 200, {
        status: result.status,
        space_id: result.spaceId,
        message: result.message,
      });
      return;
    }
    const q = new URLSearchParams({ message: result.message });
    redirect(ctx.res, `/?${q.toString()}`);
  } catch (err) {
    const status = err instanceof InviteParseError ? 400 : err instanceof SpaceControlError ? err.status : 502;
    await ctx.audit.record({
      ts: Date.now(),
      userId: principal.userId,
      sessionId: principal.sessionId,
      type: "spaces.join",
      actionClass: "write",
      method: "spaces.join",
      status: String(status),
      latencyMs: Date.now() - started,
      ip: ctx.ip,
      detail: "join failed",
    });
    const description = friendlySpaceActionError((err as Error).message);
    if (wantsJson(ctx) || header(ctx.req, "content-type")?.includes("application/json")) {
      json(ctx.res, status, {
        error: status === 400 ? "invalid_invite" : "space_helper_error",
        error_description: description,
      });
      return;
    }
    redirect(ctx.res, `/?error=${encodeURIComponent(description)}`);
  }
}

async function handleLeaveSpace(ctx: Ctx, spaceId: string): Promise<void> {
  const principal = await requireUser(ctx, { json: wantsJson(ctx) });
  if (!principal) {
    return;
  }
  const control = ctx.config.users[principal.userId]?.spaceControl;
  if (!control) {
    json(ctx.res, 503, { error: "space_control_unconfigured" });
    return;
  }
  const started = Date.now();
  try {
    const id = assertSpaceId(spaceId);
    if (control.protectedSpaceIds?.includes(id)) {
      await ctx.audit.record({
        ts: Date.now(),
        userId: principal.userId,
        sessionId: principal.sessionId,
        type: "spaces.leave",
        actionClass: "write",
        method: "spaces.leave",
        spaceId: id,
        status: "400",
        latencyMs: Date.now() - started,
        ip: ctx.ip,
        detail: "protected space",
      });
      const message = "Personal space cannot be left";
      if (wantsJson(ctx) || ctx.req.method === "DELETE") {
        json(ctx.res, 400, {
          error: "protected_space",
          error_description: message,
        });
        return;
      }
      redirect(ctx.res, `/?error=${encodeURIComponent(message)}`);
      return;
    }
    await leaveSpace(control, id);
    await ctx.audit.record({
      ts: Date.now(),
      userId: principal.userId,
      sessionId: principal.sessionId,
      type: "spaces.leave",
      actionClass: "write",
      method: "spaces.leave",
      spaceId: id,
      status: "200",
      latencyMs: Date.now() - started,
      ip: ctx.ip,
    });
    if (wantsJson(ctx) || ctx.req.method === "DELETE") {
      json(ctx.res, 200, { ok: true, space_id: id });
      return;
    }
    redirect(ctx.res, "/?message=" + encodeURIComponent("Left the space."));
  } catch (err) {
    const status = err instanceof InviteParseError ? 400 : err instanceof SpaceControlError ? err.status : 502;
    await ctx.audit.record({
      ts: Date.now(),
      userId: principal.userId,
      sessionId: principal.sessionId,
      type: "spaces.leave",
      actionClass: "write",
      method: "spaces.leave",
      spaceId,
      status: String(status),
      latencyMs: Date.now() - started,
      ip: ctx.ip,
      detail: "leave failed",
    });
    json(ctx.res, status, {
      error: status === 400 ? "invalid_space_id" : "space_helper_error",
      error_description: friendlySpaceActionError((err as Error).message),
    });
  }
}

async function loadSpaces(ctx: Ctx, userId: string) {
  const control = ctx.config.users[userId]?.spaceControl;
  if (!control) {
    return {
      configured: false,
      items: [] as SpaceInfo[],
      error: null,
      emptyMessage: null as string | null,
    };
  }
  try {
    const items = await listSpaces(control);
    return {
      configured: true,
      items,
      error: null,
      emptyMessage: items.length === 0 ? spacesListEmptyMessage(null) : null,
    };
  } catch (err) {
    return {
      configured: true,
      items: [] as SpaceInfo[],
      error: null,
      emptyMessage: spacesListEmptyMessage((err as Error).message),
    };
  }
}

async function handleGetProfile(ctx: Ctx): Promise<void> {
  const principal = await requireUser(ctx, { json: true });
  if (!principal) {
    return;
  }
  const profile = await ctx.profiles.get(principal.userId);
  json(ctx.res, 200, serializeProfile(profile));
}

async function handlePutProfile(ctx: Ctx): Promise<void> {
  const principal = await requireUser(ctx, { json: wantsJson(ctx) });
  if (!principal) {
    return;
  }
  const body = await readJsonOrForm(ctx);
  if (!body) {
    return;
  }
  const name = str(body["name"]);
  if (!name) {
    json(ctx.res, 400, { error: "invalid_request" });
    return;
  }
  try {
    const profile = await ctx.profiles.setName(principal.userId, name);
    if (wantsJson(ctx) || ctx.req.method === "PUT") {
      json(ctx.res, 200, serializeProfile(profile));
      return;
    }
    redirect(ctx.res, "/");
  } catch (err) {
    json(ctx.res, 400, { error: "invalid_request", error_description: (err as Error).message });
  }
}

async function handleGetIcon(ctx: Ctx): Promise<void> {
  const principal = await requireUser(ctx, { json: true });
  if (!principal) {
    return;
  }
  const icon =
    (await ctx.profiles.readIcon(principal.userId)) ??
    (await defaultBotIcon(PUBLIC_DIR));
  ctx.res.writeHead(200, {
    "content-type": icon.mime,
    "cache-control": "private, max-age=60",
  });
  ctx.res.end(icon.data);
}

async function handlePostIcon(ctx: Ctx): Promise<void> {
  const principal = await requireUser(ctx, { json: wantsJson(ctx) });
  if (!principal) {
    return;
  }
  const ct = header(ctx.req, "content-type") ?? "";
  const browserForm = ct.includes("multipart/form-data") && !wantsJson(ctx);
  try {
    let data: Buffer;
    let mime: string | undefined;
    if (ct.includes("multipart/form-data")) {
      const parsed = await parseMultipart(ctx.req, ctx.config.maxUploadBytes);
      const file = parsed.files.find((f) => f.fieldName === "icon") ?? parsed.files[0];
      if (!file) {
        sendIconError(ctx, 400, "Choose a PNG, JPEG, or WebP image.", browserForm);
        return;
      }
      data = file.data;
      mime = file.mime;
    } else {
      data = await readBody(ctx.req, ctx.config.maxUploadBytes);
      mime = ct || undefined;
    }
    const profile = await ctx.profiles.setIcon(principal.userId, data, mime);
    if (wantsJson(ctx) || ct.includes("application/json") || !ct.includes("multipart/form-data")) {
      json(ctx.res, 200, serializeProfile(profile));
      return;
    }
    redirect(ctx.res, "/");
  } catch (err) {
    const status = err instanceof BodyLimitError ? 413 : 400;
    sendIconError(ctx, status, iconErrorMessage(err, ctx.config.maxUploadBytes), browserForm);
  }
}

function iconErrorMessage(err: unknown, maxUploadBytes: number): string {
  if (err instanceof BodyLimitError) {
    return `Image is too large. Maximum size is ${formatByteSize(maxUploadBytes)}.`;
  }
  const msg = err instanceof Error ? err.message : "Could not upload icon.";
  if (/png|jpeg|webp|image/i.test(msg)) {
    return "Icon must be a PNG, JPEG, or WebP image.";
  }
  return msg;
}

function sendIconError(ctx: Ctx, status: number, message: string, browserForm: boolean): void {
  if (browserForm) {
    redirect(ctx.res, `/?error=${encodeURIComponent(message)}`);
    return;
  }
  json(ctx.res, status, {
    error: status === 413 ? "payload_too_large" : "invalid_request",
    error_description: message,
  });
}

async function handleClearIcon(ctx: Ctx): Promise<void> {
  const principal = await requireUser(ctx, { json: wantsJson(ctx) });
  if (!principal) {
    return;
  }
  const profile = await ctx.profiles.clearIcon(principal.userId);
  if (wantsJson(ctx) || ctx.req.method === "DELETE") {
    json(ctx.res, 200, serializeProfile(profile));
    return;
  }
  redirect(ctx.res, "/");
}

async function handleResetName(ctx: Ctx): Promise<void> {
  const principal = await requireUser(ctx, { json: wantsJson(ctx) });
  if (!principal) {
    return;
  }
  const profile = await ctx.profiles.clearName(principal.userId);
  if (wantsJson(ctx) || header(ctx.req, "accept")?.includes("application/json")) {
    json(ctx.res, 200, serializeProfile(profile));
    return;
  }
  redirect(ctx.res, "/");
}

async function handleAdminLogin(ctx: Ctx): Promise<void> {
  if (!ctx.loginLimiter.allow(`admin:${ctx.ip ?? "unknown"}`)) {
    json(ctx.res, 429, { error: "rate_limited" });
    return;
  }
  const creds = await readCredentials(ctx);
  if (!creds) {
    return;
  }
  const ok = await authenticateAdminPassword(ctx.config, creds.username, creds.password);
  if (!ok) {
    await ctx.audit.record({
      ts: Date.now(),
      userId: creds.username,
      type: "admin.login",
      actionClass: "auth",
      status: "401",
      ip: ctx.ip,
      detail: "admin login failed",
    });
    const wants = wantsJson(ctx) || header(ctx.req, "content-type")?.includes("application/json");
    if (wants) {
      json(ctx.res, 401, { error: "invalid_credentials" });
      return;
    }
    html(
      ctx.res,
      401,
      loginPage({
        action: "/admin/login",
        admin: true,
        error: "Invalid admin credentials.",
      }),
    );
    return;
  }
  const { randomToken } = await import("../crypto.js");
  const token = randomToken();
  ctx.store.createAdminSession({
    username: ctx.config.admin.username,
    token,
    ttlMs: ctx.config.adminSessionTtlSeconds * 1000,
  });
  setCookie(ctx.res, ADMIN_COOKIE, token, {
    maxAge: ctx.config.adminSessionTtlSeconds,
    secure: ctx.secure,
    path: "/admin",
  });
  await ctx.audit.record({
    ts: Date.now(),
    userId: ctx.config.admin.username,
    type: "admin.login",
    actionClass: "auth",
    status: "200",
    ip: ctx.ip,
  });
  if (wantsJson(ctx) || header(ctx.req, "content-type")?.includes("application/json")) {
    json(ctx.res, 200, { ok: true });
    return;
  }
  redirect(ctx.res, "/admin");
}

async function handleAdminLogout(ctx: Ctx): Promise<void> {
  const admin = resolveAdmin(ctx);
  if (admin) {
    ctx.store.revokeAdminSession(admin.id);
  }
  clearCookie(ctx.res, ADMIN_COOKIE, ctx.secure, "/admin");
  if (wantsJson(ctx)) {
    json(ctx.res, 200, { ok: true });
    return;
  }
  redirect(ctx.res, "/admin/login");
}

async function handleAdminPage(ctx: Ctx): Promise<void> {
  const admin = resolveAdmin(ctx);
  if (!admin) {
    redirect(ctx.res, "/admin/login");
    return;
  }
  const filter = eventFilter(ctx);
  const rows = ctx.store.queryEvents(filter).map((row) =>
    mapEventRow(row as Record<string, unknown>),
  );
  html(
    ctx.res,
    200,
    adminEventsPage({
      events: rows,
      users: Object.keys(ctx.config.users),
      filter: {
        user: ctx.url.searchParams.get("user") ?? undefined,
        from: ctx.url.searchParams.get("from") ?? undefined,
        to: ctx.url.searchParams.get("to") ?? undefined,
        type: ctx.url.searchParams.get("type") ?? undefined,
      },
    }),
  );
}

async function handleAdminEventsApi(ctx: Ctx): Promise<void> {
  const admin = resolveAdmin(ctx);
  if (!admin) {
    json(ctx.res, 401, { error: "unauthorized" });
    return;
  }
  const rows = ctx.store.queryEvents(eventFilter(ctx)).map((row) =>
    mapEventRow(row as Record<string, unknown>),
  );
  json(ctx.res, 200, { events: rows });
}

function eventFilter(ctx: Ctx) {
  const user = ctx.url.searchParams.get("user") ?? undefined;
  const type = ctx.url.searchParams.get("type") ?? undefined;
  const fromRaw = ctx.url.searchParams.get("from");
  const toRaw = ctx.url.searchParams.get("to");
  return {
    userId: user || undefined,
    type: type || undefined,
    from: fromRaw ? Date.parse(fromRaw) : undefined,
    to: toRaw ? Date.parse(toRaw) : undefined,
    limit: 200,
  };
}

function resolveUser(ctx: Ctx): Principal | null {
  const bearer = parseBearer(ctx.req);
  if (bearer) {
    const resolved = resolveBearer(ctx.store, ctx.config, bearer);
    if (resolved === "invalid" || resolved === "expired") {
      return null;
    }
    return resolved;
  }
  const cookies = parseCookies(header(ctx.req, "cookie"));
  const token = cookies[USER_COOKIE];
  if (!token) {
    return null;
  }
  const resolved = resolveBearer(ctx.store, ctx.config, token);
  if (resolved === "invalid" || resolved === "expired") {
    return null;
  }
  return { ...resolved, via: "cookie" };
}

function resolveAdmin(ctx: Ctx): { id: string; username: string } | null {
  const cookies = parseCookies(header(ctx.req, "cookie"));
  const token = cookies[ADMIN_COOKIE] ?? parseBearer(ctx.req);
  if (!token) {
    return null;
  }
  const session = ctx.store.getAdminSessionByToken(token);
  if (!session || session.revokedAt != null || session.expiresAt < Date.now()) {
    return null;
  }
  if (session.username !== ctx.config.admin.username) {
    return null;
  }
  return session;
}

async function requireUser(
  ctx: Ctx,
  opts: { bearerOnly?: boolean; json?: boolean },
): Promise<Principal | null> {
  if (opts.bearerOnly) {
    const token = parseBearer(ctx.req);
    if (!token) {
      unauthorized(ctx, "missing_token");
      return null;
    }
    const resolved = resolveBearer(ctx.store, ctx.config, token);
    if (resolved === "expired") {
      unauthorized(ctx, "invalid_token");
      return null;
    }
    if (resolved === "invalid") {
      unauthorized(ctx, "invalid_token");
      return null;
    }
    return resolved;
  }
  const principal = resolveUser(ctx);
  if (!principal) {
    if (opts.json) {
      unauthorized(ctx, "invalid_token");
    } else {
      redirect(ctx.res, "/login");
    }
    return null;
  }
  return principal;
}

function unauthorized(ctx: Ctx, error: string): void {
  ctx.res.writeHead(401, {
    "content-type": "application/json",
    "www-authenticate": wwwAuthenticate(ctx.config, error),
  });
  ctx.res.end(JSON.stringify({ error: "unauthorized", error_description: error }));
}

type McpAuthFailureReason =
  | "missing_token"
  | "invalid_scheme"
  | "invalid_token"
  | "expired_token";

/**
 * Record a 401 on /mcp with non-secret diagnostics only: never the token,
 * a prefix of it, or a hash of it.
 */
async function auditMcpAuthFailure(ctx: Ctx): Promise<void> {
  const raw = header(ctx.req, "authorization");
  const present = typeof raw === "string" && raw.trim().length > 0;
  let scheme: "none" | "Bearer" | "other" = "none";
  if (present) {
    scheme = /^Bearer(\s|$)/i.test(raw.trim()) ? "Bearer" : "other";
  }
  const token = parseBearer(ctx.req);
  let reason: McpAuthFailureReason;
  if (!present) {
    reason = "missing_token";
  } else if (!token) {
    reason = scheme === "Bearer" ? "missing_token" : "invalid_scheme";
  } else {
    const resolved = resolveBearer(ctx.store, ctx.config, token);
    reason = resolved === "expired" ? "expired_token" : "invalid_token";
  }
  const ua = header(ctx.req, "user-agent");
  const mcpSession = header(ctx.req, "mcp-session-id");
  try {
    await ctx.audit.record({
      ts: Date.now(),
      userId: null,
      type: "mcp.auth_failed",
      actionClass: "auth",
      method: ctx.req.method ?? null,
      status: "401",
      ip: ctx.ip,
      detail: JSON.stringify({
        reason,
        http_method: ctx.req.method ?? null,
        auth_header_present: present,
        auth_scheme: scheme,
        user_agent: typeof ua === "string" ? ua.slice(0, 200) : null,
        mcp_session_id_present: typeof mcpSession === "string" && mcpSession.length > 0,
      }),
    });
  } catch {
    /* auditing must never break the 401 response */
  }
}

function parseBearer(req: IncomingMessage): string | null {
  const raw = header(req, "authorization");
  if (!raw) {
    return null;
  }
  const match = /^Bearer\s+(\S+)/i.exec(raw);
  return match?.[1] ?? null;
}

function applyCors(ctx: Ctx): void {
  const origin = header(ctx.req, "origin");
  if (!origin) {
    return;
  }
  const allowed =
    ctx.config.allowedOrigins.includes(origin) ||
    origin === new URL(ctx.config.publicBaseUrl).origin;
  if (!allowed) {
    return;
  }
  ctx.res.setHeader("access-control-allow-origin", origin);
  ctx.res.setHeader("vary", "Origin");
  ctx.res.setHeader(
    "access-control-allow-headers",
    "Authorization, Content-Type, Accept, MCP-Protocol-Version, Mcp-Session-Id, Last-Event-ID",
  );
  ctx.res.setHeader("access-control-allow-methods", "GET, POST, DELETE, OPTIONS, PUT");
  ctx.res.setHeader(
    "access-control-expose-headers",
    "Mcp-Session-Id, MCP-Protocol-Version, WWW-Authenticate",
  );
}

async function readCredentials(ctx: Ctx): Promise<{
  username: string;
  password: string;
  next?: string;
} | null> {
  const body = await readJsonOrForm(ctx);
  if (!body) {
    return null;
  }
  const username = str(body["username"]);
  const password = str(body["password"]);
  if (!username || !password) {
    json(ctx.res, 400, { error: "invalid_request" });
    return null;
  }
  return { username, password, next: str(body["next"]) };
}

async function readJsonOrForm(ctx: Ctx): Promise<Record<string, unknown> | null> {
  const ct = header(ctx.req, "content-type") ?? "";
  try {
    const buf = await readBody(ctx.req, ctx.config.maxJsonBodyBytes);
    if (ct.includes("application/json")) {
      const parsed = parseJsonBody(buf);
      return parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : {};
    }
    return parseForm(buf);
  } catch (err) {
    if (err instanceof BodyLimitError) {
      json(ctx.res, 413, { error: "payload_too_large" });
      return null;
    }
    json(ctx.res, 400, { error: "invalid_request" });
    return null;
  }
}

function bodyError(res: ServerResponse) {
  return (err: unknown): null => {
    const status = err instanceof BodyLimitError ? 413 : 400;
    json(res, status, { error: status === 413 ? "payload_too_large" : "invalid_request" });
    return null;
  };
}

function wantsJson(ctx: Ctx): boolean {
  const accept = header(ctx.req, "accept") ?? "";
  return accept.includes("application/json");
}

function str(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function json(res: ServerResponse, status: number, body: unknown): void {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (status === 413) {
    headers["connection"] = "close";
  }
  res.writeHead(status, headers);
  res.end(JSON.stringify(body));
}

function html(res: ServerResponse, status: number, body: string): void {
  res.writeHead(status, { "content-type": "text/html; charset=utf-8" });
  res.end(body);
}

function redirect(res: ServerResponse, location: string): void {
  res.writeHead(302, { location });
  res.end();
}

function serializeProfile(profile: {
  userId: string;
  name: string;
  nameCustom: boolean;
  nameSource: string;
  iconRelativePath: string | null;
  iconMime: string | null;
  iconSource: string;
  updatedAt: number;
  anytypeSync: { attempted: boolean; synced: boolean; note: string };
}) {
  return {
    user: profile.userId,
    name: profile.name,
    has_icon: Boolean(profile.iconRelativePath),
    icon_url: "/api/bot-profile/icon",
    updated_at: profile.updatedAt,
    anytype_sync: profile.anytypeSync,
    name_custom: profile.nameCustom,
    name_source: profile.nameSource,
    icon_source: profile.iconSource,
  };
}
