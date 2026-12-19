import type { IncomingMessage, ServerResponse } from "node:http";
import type { AuditLogger } from "../audit.js";
import type { Principal } from "../auth/tokens.js";
import type {
  AppConfig,
  BotProfile,
  JsonRpcMessage,
  JsonRpcResponse,
  UserConfig,
} from "../types.js";
import type { Store } from "../store.js";
import {
  classifyAction,
  extractSpaces,
  extractToolName,
  header,
  isObject,
} from "../util.js";
import { proxyToHttpBackend, wantsJson, wantsSse } from "./http-proxy.js";
import {
  firstMethod,
  firstRequest,
  jsonRpcError,
  parseMcpPayload,
} from "./jsonrpc.js";
import {
  filterProtectedSpaces,
  mergeJsonRpcPayloads,
  partitionProtectedMessages,
  protectedSpaceIdSet,
  transformSseEvent,
} from "./space-guard.js";
import {
  executeGatewaySpaceTool,
  injectGatewaySpaceTools,
  splitGatewaySpaceToolCalls,
} from "./space-tools.js";
import { createStdioBridge, type StdioBridge } from "./stdio.js";
import type { BotProfileStore } from "../profiles/bot.js";

const SUPPORTED_DEFAULT = "2025-03-26";

export class McpRouter {
  private readonly stdio = new Map<string, StdioBridge>();
  private readonly sseQueues = new Map<string, ServerResponse[]>();

  constructor(
    private readonly config: AppConfig,
    private readonly store: Store,
    private readonly audit: AuditLogger,
    private readonly profiles: BotProfileStore,
  ) {}

  close(): void {
    for (const bridge of this.stdio.values()) {
      bridge.close();
    }
    this.stdio.clear();
  }

  async handlePost(
    req: IncomingMessage,
    res: ServerResponse,
    principal: Principal,
    body: Buffer,
  ): Promise<void> {
    const started = Date.now();
    const incomingSessionHint = header(req, "mcp-session-id");
    if (await this.rejectBadOrigin(req, res, principal, "POST", incomingSessionHint, started)) {
      return;
    }
    const protocolCheck = await this.checkProtocolVersion(
      req,
      res,
      true,
      principal,
      "POST",
      incomingSessionHint,
      started,
    );
    if (!protocolCheck.ok) {
      return;
    }

    let payload: unknown;
    try {
      payload = body.length === 0 ? null : JSON.parse(body.toString("utf8"));
    } catch {
      await this.auditRejection(principal, "POST", 400, incomingSessionHint, started, "parse_error");
      this.json(res, 400, jsonRpcError(null, -32700, "Parse error"));
      return;
    }

    let parsed;
    try {
      parsed = parseMcpPayload(payload);
    } catch {
      await this.auditRejection(principal, "POST", 400, incomingSessionHint, started, "invalid_request");
      this.json(res, 400, jsonRpcError(null, -32600, "Invalid Request"));
      return;
    }

    const method = firstMethod(parsed.messages);
    const request = firstRequest(parsed.messages);
    const incomingSession = header(req, "mcp-session-id");
    const isInitialize = method === "initialize";

    if (!isInitialize && this.config.mcpProtocolVersions.length > 0) {
      /* protocol already checked; initialize may omit header */
    }

    let mcpSession = incomingSession
      ? this.store.getMcpSession(incomingSession)
      : null;
    if (incomingSession && mcpSession && mcpSession.userId !== principal.userId) {
      await this.audit.record({
        ts: Date.now(),
        userId: principal.userId,
        sessionId: principal.sessionId,
        mcpSessionId: incomingSession,
        type: "mcp.request",
        actionClass: "other",
        method,
        status: "403",
        latencyMs: Date.now() - started,
        ip: null,
        detail: "cross-user mcp session rejected",
      });
      res.writeHead(403, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          error: "forbidden",
          error_description: "MCP session does not belong to the authenticated user",
        }),
      );
      return;
    }
    if (incomingSession && mcpSession?.terminatedAt != null) {
      await this.auditRejection(principal, method, 404, incomingSession, started, "session_terminated");
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "session_terminated" }));
      return;
    }
    if (incomingSession && !mcpSession) {
      await this.auditRejection(principal, method, 404, incomingSession, started, "unknown_session");
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "unknown_session" }));
      return;
    }
    if (!isInitialize && !incomingSession) {
      await this.auditRejection(principal, method, 400, null, started, "missing_mcp_session");
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "missing_mcp_session" }));
      return;
    }

    if (isInitialize && !mcpSession) {
      mcpSession = this.store.createMcpSession({
        userId: principal.userId,
        authSessionId: principal.sessionId,
        protocolVersion: protocolCheck.version,
      });
    }
    if (!mcpSession) {
      this.json(res, 500, jsonRpcError(request?.id ?? null, -32603, "Internal error"));
      return;
    }

    this.store.updateMcpSession(mcpSession.id, { lastSeenAt: Date.now() });

    const user = this.config.users[principal.userId];
    if (!user) {
      await this.auditRejection(principal, method, 403, mcpSession.id, started, "unknown_user");
      this.json(res, 403, { error: "unknown_user" });
      return;
    }

    const toolName =
      method === "tools/call" ? extractToolName(request?.params) : null;
    const spaces = extractSpaces(request?.params);
    const actionClass = classifyAction(method, toolName);
    const protectedIds = protectedSpaceIdSet(user);
    const wasBatch = Array.isArray(payload);
    const { gatewayRequests, rest } = splitGatewaySpaceToolCalls(
      parsed.messages,
    );
    const { allowed, blockedResults, blockedRequests } =
      partitionProtectedMessages(rest, protectedIds);

    const headers: Record<string, string> = {
      "mcp-session-id": mcpSession.id,
    };
    if (protocolCheck.version) {
      headers["mcp-protocol-version"] = protocolCheck.version;
    }

    for (const blocked of blockedRequests) {
      const blockedTool =
        blocked.method === "tools/call" ? extractToolName(blocked.params) : null;
      const blockedSpaces = extractSpaces(blocked.params);
      await this.audit.record({
        ts: Date.now(),
        userId: principal.userId,
        sessionId: principal.sessionId,
        mcpSessionId: mcpSession.id,
        type: blocked.method === "tools/call" ? "tools/call" : "mcp.request",
        actionClass: classifyAction(blocked.method, blockedTool),
        method: blocked.method,
        toolName: blockedTool,
        spaceId: blockedSpaces.spaceId,
        spaces: blockedSpaces.spaces,
        status: "403",
        latencyMs: Date.now() - started,
        detail: "protected space",
      });
    }

    const gatewayResults: JsonRpcResponse[] = [];
    for (const gatewayRequest of gatewayRequests) {
      gatewayResults.push(
        await executeGatewaySpaceTool({
          request: gatewayRequest,
          user,
          audit: this.audit,
          userId: principal.userId,
          sessionId: principal.sessionId,
          mcpSessionId: mcpSession.id,
        }),
      );
    }
    const localResults = [...blockedResults, ...gatewayResults];

    try {
      if (allowed.length === 0) {
        const out = this.decorateSpaceTools(
          mergeJsonRpcPayloads(
            wasBatch,
            parsed.messages,
            localResults,
            null,
          ),
          user,
        );
        this.writeMcpPayload(req, res, headers, out);
        return;
      }

      const allowedParsed = parseMcpPayload(
        allowed.length === 1 && !wasBatch ? allowed[0] : allowed,
      );
      const unchanged =
        blockedRequests.length === 0 &&
        gatewayRequests.length === 0 &&
        allowed.length === parsed.messages.length;
      const forwardBody = unchanged
        ? body
        : Buffer.from(
            JSON.stringify(wasBatch ? allowed : allowed[0]),
            "utf8",
          );

      if (allowedParsed.onlyNotificationsOrResponses) {
        await this.forward(
          principal,
          mcpSession.id,
          allowed,
          forwardBody,
          req,
          protectedIds,
        );
        if (localResults.length > 0) {
          const out = this.decorateSpaceTools(
            mergeJsonRpcPayloads(
              wasBatch,
              parsed.messages,
              localResults,
              null,
            ),
            user,
          );
          this.writeMcpPayload(req, res, headers, out);
          return;
        }
        await this.audit.record({
          ts: Date.now(),
          userId: principal.userId,
          sessionId: principal.sessionId,
          mcpSessionId: mcpSession.id,
          type: method === "initialize" ? "mcp.connect" : "mcp.request",
          actionClass,
          method,
          toolName,
          spaceId: spaces.spaceId,
          spaces: spaces.spaces,
          status: "202",
          latencyMs: Date.now() - started,
        });
        res.writeHead(202);
        res.end();
        return;
      }

      const result = await this.forward(
        principal,
        mcpSession.id,
        allowed,
        forwardBody,
        req,
        protectedIds,
      );

      if (isInitialize) {
        result.payload = this.decorateInitialize(
          result.payload,
          await this.profiles.get(principal.userId),
        );
        if (result.upstreamSessionId) {
          this.store.updateMcpSession(mcpSession.id, {
            upstreamSessionId: result.upstreamSessionId,
            protocolVersion: protocolCheck.version,
          });
        }
      }

      result.payload = this.decorateSpaceTools(
        mergeJsonRpcPayloads(
          wasBatch,
          parsed.messages,
          localResults,
          result.payload,
        ),
        user,
      );

      await this.audit.record({
        ts: Date.now(),
        userId: principal.userId,
        sessionId: principal.sessionId,
        mcpSessionId: mcpSession.id,
        type:
          isInitialize
            ? "mcp.connect"
            : method === "tools/call"
              ? "tools/call"
              : "mcp.request",
        actionClass,
        method,
        toolName,
        spaceId: spaces.spaceId,
        spaces: spaces.spaces,
        status: "200",
        latencyMs: Date.now() - started,
      });

      this.writeMcpPayload(req, res, headers, result.payload);
    } catch (err) {
      await this.audit.record({
        ts: Date.now(),
        userId: principal.userId,
        sessionId: principal.sessionId,
        mcpSessionId: mcpSession.id,
        type: method === "tools/call" ? "tools/call" : "mcp.request",
        actionClass,
        method,
        toolName,
        spaceId: spaces.spaceId,
        spaces: spaces.spaces,
        status: "502",
        latencyMs: Date.now() - started,
        detail: "upstream error",
      });
      this.json(
        res,
        502,
        jsonRpcError(
          request?.id ?? null,
          -32000,
          "Upstream MCP backend error",
          { message: (err as Error).message },
        ),
      );
    }
  }

  async handleGet(
    req: IncomingMessage,
    res: ServerResponse,
    principal: Principal,
  ): Promise<void> {
    const started = Date.now();
    const sessionId = header(req, "mcp-session-id");
    if (await this.rejectBadOrigin(req, res, principal, "GET", sessionId, started)) {
      return;
    }
    if (!(await this.checkProtocolVersion(req, res, false, principal, "GET", sessionId, started)).ok) {
      return;
    }
    if (!header(req, "accept")?.includes("text/event-stream")) {
      await this.auditRejection(principal, "GET", 405, sessionId, started, "missing_sse_accept");
      res.writeHead(405, { allow: "GET, POST, DELETE" });
      res.end();
      return;
    }
    if (!sessionId) {
      await this.auditRejection(principal, "GET", 400, null, started, "missing_mcp_session");
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "missing_mcp_session" }));
      return;
    }
    const session = this.store.getMcpSession(sessionId);
    if (!session) {
      await this.auditRejection(principal, "GET", 404, sessionId, started, "unknown_session");
      res.writeHead(404);
      res.end();
      return;
    }
    if (session.userId !== principal.userId) {
      await this.auditRejection(principal, "GET", 403, sessionId, started, "cross_user_session");
      res.writeHead(403);
      res.end();
      return;
    }
    if (session.terminatedAt != null) {
      await this.auditRejection(principal, "GET", 404, sessionId, started, "session_terminated");
      res.writeHead(404);
      res.end();
      return;
    }

    const user = this.config.users[principal.userId];
    if (user?.backend.type === "http") {
      const ac = new AbortController();
      req.on("close", () => ac.abort());
      const protectedIds = protectedSpaceIdSet(user);
      try {
        const proxied = await proxyToHttpBackend({
          backend: user.backend,
          method: "GET",
          accept: "text/event-stream",
          upstreamSessionId: session.upstreamSessionId,
          protocolVersion: session.protocolVersion,
          lastEventId: header(req, "last-event-id"),
          signal: ac.signal,
          pipeTo: res,
          sseTransform:
            protectedIds.size > 0
              ? (raw) => transformSseEvent(raw, protectedIds)
              : undefined,
        });
        if (!proxied.streamed && !res.headersSent) {
          const outHeaders: Record<string, string> = {};
          if (proxied.contentType) {
            outHeaders["content-type"] = proxied.contentType;
          }
          if (proxied.status === 405) {
            outHeaders["allow"] = "POST, DELETE, OPTIONS";
          }
          if (proxied.body.length > 0) {
            outHeaders["content-length"] = proxied.body.length.toString();
          }
          if (proxied.status >= 400) {
            await this.auditRejection(
              principal,
              "GET",
              proxied.status,
              session.id,
              started,
              "upstream_get_rejected",
            );
          }
          res.writeHead(proxied.status, outHeaders);
          res.end(proxied.body);
        }
      } catch {
        if (!res.headersSent) {
          res.writeHead(502);
        }
        res.end();
      }
      return;
    }

    res.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
      "x-accel-buffering": "no",
      "mcp-session-id": session.id,
    });
    res.write(": connected\n\n");
    const list = this.sseQueues.get(session.id) ?? [];
    list.push(res);
    this.sseQueues.set(session.id, list);
    const ping = setInterval(() => {
      res.write(": ping\n\n");
    }, 15_000);
    const cleanup = () => {
      clearInterval(ping);
      const current = this.sseQueues.get(session.id) ?? [];
      this.sseQueues.set(
        session.id,
        current.filter((s) => s !== res),
      );
    };
    req.on("close", cleanup);
    res.on("close", cleanup);
  }

  async handleDelete(
    req: IncomingMessage,
    res: ServerResponse,
    principal: Principal,
  ): Promise<void> {
    const started = Date.now();
    const sessionId = header(req, "mcp-session-id");
    if (await this.rejectBadOrigin(req, res, principal, "DELETE", sessionId, started)) {
      return;
    }
    if (!sessionId) {
      await this.auditRejection(principal, "DELETE", 400, null, started, "missing_mcp_session");
      res.writeHead(400);
      res.end();
      return;
    }
    const session = this.store.getMcpSession(sessionId);
    if (!session) {
      await this.auditRejection(principal, "DELETE", 404, sessionId, started, "unknown_session");
      res.writeHead(404);
      res.end();
      return;
    }
    if (session.userId !== principal.userId) {
      await this.auditRejection(principal, "DELETE", 403, sessionId, started, "cross_user_session");
      res.writeHead(403);
      res.end();
      return;
    }
    this.store.terminateMcpSession(sessionId);
    const bridge = this.stdio.get(sessionId);
    bridge?.close();
    this.stdio.delete(sessionId);
    const streams = this.sseQueues.get(sessionId) ?? [];
    for (const stream of streams) {
      stream.end();
    }
    this.sseQueues.delete(sessionId);

    const user = this.config.users[principal.userId];
    if (user?.backend.type === "http" && session.upstreamSessionId) {
      try {
        await proxyToHttpBackend({
          backend: user.backend,
          method: "DELETE",
          upstreamSessionId: session.upstreamSessionId,
          protocolVersion: session.protocolVersion,
        });
      } catch {
        /* ignore upstream DELETE failures */
      }
    }
    await this.audit.record({
      ts: Date.now(),
      userId: principal.userId,
      sessionId: principal.sessionId,
      mcpSessionId: sessionId,
      type: "mcp.request",
      actionClass: "other",
      method: "session/terminate",
      status: "204",
      latencyMs: 0,
    });
    res.writeHead(204);
    res.end();
  }

  private async forward(
    principal: Principal,
    gatewaySessionId: string,
    messages: JsonRpcMessage[],
    rawBody: Buffer,
    req: IncomingMessage,
    protectedIds: Set<string>,
  ): Promise<{ payload: unknown; upstreamSessionId: string | null }> {
    const user = this.config.users[principal.userId];
    if (!user) {
      throw new Error("unknown user");
    }
    const session = this.store.getMcpSession(gatewaySessionId);
    if (!session) {
      throw new Error("missing session");
    }
    const sseTransform =
      protectedIds.size > 0
        ? (raw: string) => transformSseEvent(raw, protectedIds)
        : undefined;
    if (user.backend.type === "http") {
      const isInitialize = firstMethod(messages) === "initialize";
      const proxied = await proxyToHttpBackend({
        backend: user.backend,
        method: "POST",
        body: rawBody,
        accept: header(req, "accept") ?? "application/json, text/event-stream",
        contentType: header(req, "content-type") ?? "application/json",
        upstreamSessionId: isInitialize ? null : session.upstreamSessionId,
        protocolVersion:
          header(req, "mcp-protocol-version") ?? session.protocolVersion,
        sseTransform,
      });
      let payload: unknown = null;
      if (proxied.body.length > 0) {
        const text = proxied.body.toString("utf8");
        if ((proxied.contentType ?? "").includes("text/event-stream")) {
          payload = parseSseJson(text) ?? text;
        } else {
          try {
            payload = JSON.parse(text);
          } catch {
            payload = text;
          }
        }
      }
      if (protectedIds.size > 0) {
        payload = filterProtectedSpaces(payload, protectedIds);
      }
      if (proxied.status >= 400) {
        throw new Error(`upstream HTTP ${proxied.status}`);
      }
      return {
        payload,
        upstreamSessionId: proxied.mcpSessionId ?? session.upstreamSessionId,
      };
    }

    const bridge = this.stdioFor(gatewaySessionId, principal.userId);
    let last: unknown = null;
    for (const message of messages) {
      const result = await bridge.send(message);
      if (result != null) {
        last = result;
      }
    }
    if (protectedIds.size > 0) {
      last = filterProtectedSpaces(last, protectedIds);
    }
    return { payload: last, upstreamSessionId: null };
  }

  private stdioFor(sessionId: string, userId: string): StdioBridge {
    const existing = this.stdio.get(sessionId);
    if (existing) {
      return existing;
    }
    const user = this.config.users[userId];
    if (!user || user.backend.type !== "stdio") {
      throw new Error("stdio backend not configured");
    }
    const protectedIds = protectedSpaceIdSet(user);
    const bridge = createStdioBridge(userId, user.backend);
    bridge.on("message", (msg: unknown) => {
      const filtered =
        protectedIds.size > 0 ? filterProtectedSpaces(msg, protectedIds) : msg;
      const streams = this.sseQueues.get(sessionId) ?? [];
      for (const stream of streams) {
        stream.write(`event: message\ndata: ${JSON.stringify(filtered)}\n\n`);
      }
    });
    bridge.on("stderr", (chunk: string) => {
      process.stderr.write(`[stdio:${userId}] ${chunk}`);
    });
    this.stdio.set(sessionId, bridge);
    return bridge;
  }

  private decorateSpaceTools(payload: unknown, user: UserConfig): unknown {
    if (!user.spaceControl) {
      return payload;
    }
    return injectGatewaySpaceTools(payload);
  }

  private decorateInitialize(payload: unknown, profile: BotProfile): unknown {
    if (!isObject(payload)) {
      return payload;
    }
    const result = isObject(payload["result"])
      ? { ...payload["result"] }
      : payload["result"];
    if (!isObject(result)) {
      return payload;
    }
    const serverInfo = isObject(result["serverInfo"])
      ? { ...result["serverInfo"] }
      : {};
    serverInfo["name"] = profile.name;
    serverInfo["title"] = profile.name;
    return { ...payload, result: { ...result, serverInfo } };
  }

  private async auditRejection(
    principal: Principal,
    method: string | null,
    status: number,
    mcpSessionId: string | null | undefined,
    started: number,
    detail: string,
  ): Promise<void> {
    await this.audit.record({
      ts: Date.now(),
      userId: principal.userId,
      sessionId: principal.sessionId,
      mcpSessionId: mcpSessionId ?? null,
      type: "mcp.request",
      actionClass: "other",
      method,
      status: String(status),
      latencyMs: Date.now() - started,
      detail,
    });
  }

  private async rejectBadOrigin(
    req: IncomingMessage,
    res: ServerResponse,
    principal: Principal,
    method: string,
    mcpSessionId: string | null | undefined,
    started: number,
  ): Promise<boolean> {
    const origin = header(req, "origin");
    if (!origin) {
      return false;
    }
    if (this.config.allowedOrigins.includes(origin)) {
      return false;
    }
    const publicOrigin = new URL(this.config.publicBaseUrl).origin;
    if (origin === publicOrigin) {
      return false;
    }
    await this.auditRejection(principal, method, 403, mcpSessionId, started, "forbidden_origin");
    res.writeHead(403, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        jsonrpc: "2.0",
        error: { code: -32000, message: "Forbidden origin" },
        id: null,
      }),
    );
    return true;
  }

  private async checkProtocolVersion(
    req: IncomingMessage,
    res: ServerResponse,
    _initializing: boolean,
    principal: Principal,
    method: string,
    mcpSessionId: string | null | undefined,
    started: number,
  ): Promise<{ ok: boolean; version: string }> {
    const raw = header(req, "mcp-protocol-version");
    if (!raw) {
      return {
        ok: true,
        version: this.config.defaultMcpProtocolVersion || SUPPORTED_DEFAULT,
      };
    }
    if (!this.config.mcpProtocolVersions.includes(raw)) {
      await this.auditRejection(
        principal,
        method,
        400,
        mcpSessionId,
        started,
        "unsupported_protocol_version",
      );
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "unsupported_protocol_version" }));
      return { ok: false, version: raw };
    }
    return { ok: true, version: raw };
  }

  private writeMcpPayload(
    req: IncomingMessage,
    res: ServerResponse,
    headers: Record<string, string>,
    payload: unknown,
  ): void {
    const useSse = wantsSse(req) && !wantsJson(req);
    if (useSse) {
      res.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-cache, no-transform",
        connection: "keep-alive",
        "x-accel-buffering": "no",
        ...headers,
      });
      res.write("id: 0\ndata: \n\n");
      res.write(`event: message\ndata: ${JSON.stringify(payload)}\n\n`);
      res.end();
      return;
    }
    const body = JSON.stringify(payload);
    res.writeHead(200, {
      "content-type": "application/json",
      "content-length": Buffer.byteLength(body).toString(),
      ...headers,
    });
    res.end(body);
  }

  private json(res: ServerResponse, status: number, body: unknown): void {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  }
}

function parseSseJson(text: string): unknown | null {
  const lines = text.split(/\r?\n/);
  const data: string[] = [];
  for (const line of lines) {
    if (line.startsWith("data:")) {
      data.push(line.slice(5).trimStart());
    }
  }
  const blob = data.join("\n").trim();
  if (!blob) {
    return null;
  }
  try {
    return JSON.parse(blob);
  } catch {
    return null;
  }
}
