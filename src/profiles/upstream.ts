import { proxyToHttpBackend } from "../mcp/http-proxy.js";
import type { HttpBackendConfig, UserConfig } from "../types.js";
import { isObject } from "../util.js";

export const LIVE_PROFILE_SUCCESS_TTL_MS = 5 * 60 * 1000;
export const LIVE_PROFILE_FAILURE_TTL_MS = 60 * 1000;
export const LIVE_PROFILE_TIMEOUT_MS = 3000;

export type LiveAccount = {
  ok: boolean;
  name: string | null;
  icon: { data: Buffer; mime: string } | null;
  fetchedAt: number;
};

export function emptyLiveAccount(fetchedAt = Date.now()): LiveAccount {
  return { ok: false, name: null, icon: null, fetchedAt };
}

export function resolveUpstreamMcp(user: UserConfig): HttpBackendConfig | null {
  const url =
    (typeof user.upstreamUrl === "string" && user.upstreamUrl.trim()
      ? user.upstreamUrl.trim()
      : null) ?? (user.backend.type === "http" ? user.backend.url : null);
  if (!url) {
    return null;
  }
  const authorization =
    user.backend.type === "http" ? user.backend.authorization : undefined;
  return { type: "http", url, authorization };
}

export class LiveAccountCache {
  clock: () => number = Date.now;
  successTtlMs = LIVE_PROFILE_SUCCESS_TTL_MS;
  failureTtlMs = LIVE_PROFILE_FAILURE_TTL_MS;
  timeoutMs = LIVE_PROFILE_TIMEOUT_MS;

  private readonly entries = new Map<string, { account: LiveAccount; expiresAt: number }>();
  private readonly inflight = new Map<string, Promise<LiveAccount>>();

  constructor(
    private readonly loader: (
      user: UserConfig,
      timeoutMs: number,
    ) => Promise<LiveAccount> = fetchLiveAccount,
  ) {}

  async get(userId: string, user: UserConfig | undefined): Promise<LiveAccount> {
    if (!user) {
      return emptyLiveAccount(this.clock());
    }
    const now = this.clock();
    const hit = this.entries.get(userId);
    if (hit && hit.expiresAt > now) {
      return hit.account;
    }
    const pending = this.inflight.get(userId);
    if (pending) {
      return pending;
    }
    const task = this.load(userId, user);
    this.inflight.set(userId, task);
    try {
      return await task;
    } finally {
      this.inflight.delete(userId);
    }
  }

  clear(userId?: string): void {
    if (userId) {
      this.entries.delete(userId);
    } else {
      this.entries.clear();
    }
  }

  private async load(userId: string, user: UserConfig): Promise<LiveAccount> {
    let account: LiveAccount;
    try {
      account = await this.loader(user, this.timeoutMs);
    } catch {
      account = emptyLiveAccount(this.clock());
    }
    const ttl = account.ok ? this.successTtlMs : this.failureTtlMs;
    this.entries.set(userId, { account, expiresAt: this.clock() + ttl });
    return account;
  }
}

export async function fetchLiveAccount(
  user: UserConfig,
  timeoutMs = LIVE_PROFILE_TIMEOUT_MS,
): Promise<LiveAccount> {
  const backend = resolveUpstreamMcp(user);
  const fetchedAt = Date.now();
  if (!backend) {
    return emptyLiveAccount(fetchedAt);
  }
  const signal = AbortSignal.timeout(timeoutMs);
  let sessionId: string | null = null;
  const protocolVersion = "2025-03-26";
  try {
    const init = await mcpRpc(
      backend,
      {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion,
          capabilities: {},
          clientInfo: { name: "anytype-mcp-gateway-profile", version: "1.0.0" },
        },
      },
      null,
      protocolVersion,
      signal,
    );
    sessionId = init.sessionId;
    const initResult = jsonRpcResult(init.payload);
    if (initResult == null) {
      return emptyLiveAccount(fetchedAt);
    }

    await mcpRpc(
      backend,
      { jsonrpc: "2.0", method: "notifications/initialized" },
      sessionId,
      protocolVersion,
      signal,
    ).catch(() => undefined);

    const spacesPayload = await mcpRpc(
      backend,
      {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "API-list-spaces", arguments: {} },
      },
      sessionId,
      protocolVersion,
      signal,
    );
    const spaceId = firstSpaceId(unwrapMcpToolResult(spacesPayload.payload));

    const memberArgs: Record<string, string> = {};
    if (spaceId) {
      memberArgs["space_id"] = spaceId;
    }
    const memberPayload = await mcpRpc(
      backend,
      {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "API-get-member-me", arguments: memberArgs },
      },
      sessionId,
      protocolVersion,
      signal,
    );
    const member = parseMemberFields(unwrapMcpToolResult(memberPayload.payload));
    let icon: LiveAccount["icon"] = extractIconFromMcpPayload(memberPayload.payload);

    const fileRef = member.iconImage;
    if (!icon && fileRef && looksLikeFileIdOrUrl(fileRef)) {
      if (/^https?:\/\//i.test(fileRef)) {
        icon = await fetchImageUrl(fileRef, signal);
      } else if (spaceId) {
        // Preferred: the per-user space-helper streams the bytes from the local
        // Anytype API (GET /v2/spaces/{space}/files/{file}/content).
        icon = await fetchIconViaSpaceHelper(user, spaceId, fileRef, signal);
      }
      if (!icon && !/^https?:\/\//i.test(fileRef) && spaceId) {
        // Fallback: API-download-file. Current anytype-mcp saves the file inside
        // its own container and returns only a local path, so this only yields
        // an image when the server inlines the bytes.
        const downloaded = await mcpRpc(
          backend,
          {
            jsonrpc: "2.0",
            id: 4,
            method: "tools/call",
            params: {
              name: "API-download-file",
              arguments: { space_id: spaceId, file_id: fileRef },
            },
          },
          sessionId,
          protocolVersion,
          signal,
        );
        icon = extractIconFromMcpPayload(downloaded.payload);
      }
    }

    return {
      ok: true,
      name: member.name,
      icon,
      fetchedAt,
    };
  } catch {
    return emptyLiveAccount(fetchedAt);
  } finally {
    if (sessionId) {
      void proxyToHttpBackend({
        backend,
        method: "DELETE",
        upstreamSessionId: sessionId,
        protocolVersion,
        signal: AbortSignal.timeout(800),
      }).catch(() => undefined);
    }
  }
}

export type MemberFields = {
  name: string | null;
  iconImage: string | null;
};

export function parseMemberFields(value: unknown): MemberFields {
  let name: string | null = null;
  let globalName: string | null = null;
  let iconImage: string | null = null;

  const visit = (node: unknown, depth: number): void => {
    if (depth > 10 || node == null) {
      return;
    }
    if (Array.isArray(node)) {
      for (const item of node) {
        visit(item, depth + 1);
      }
      return;
    }
    if (!isObject(node)) {
      return;
    }
    if (typeof node["name"] === "string" && node["name"].trim() && !name) {
      name = node["name"].trim();
    }
    if (typeof node["global_name"] === "string" && node["global_name"].trim() && !globalName) {
      globalName = node["global_name"].trim();
    }
    const icon =
      node["icon_image"] ?? node["iconImage"] ?? node["icon_object"] ?? node["icon"];
    if (!iconImage) {
      if (typeof icon === "string" && icon.trim()) {
        iconImage = icon.trim();
      } else if (isObject(icon)) {
        const id = icon["id"] ?? icon["file_id"] ?? icon["fileId"] ?? icon["image"];
        if (typeof id === "string" && id.trim()) {
          iconImage = id.trim();
        }
      }
    }
    for (const child of Object.values(node)) {
      visit(child, depth + 1);
    }
  };

  visit(value, 0);
  return { name: name ?? globalName, iconImage };
}

export function unwrapMcpToolResult(payload: unknown): unknown {
  const result = isObject(payload) && "result" in payload ? payload["result"] : payload;
  if (!isObject(result)) {
    return result;
  }
  if (result["structuredContent"] != null) {
    return result["structuredContent"];
  }
  if (Array.isArray(result["content"])) {
    for (const item of result["content"]) {
      if (!isObject(item) || typeof item["text"] !== "string") {
        continue;
      }
      const trimmed = item["text"].trim();
      if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
        try {
          return JSON.parse(trimmed);
        } catch {
          /* keep looking */
        }
      }
    }
  }
  return result;
}

export function extractIconFromMcpPayload(payload: unknown): LiveAccount["icon"] {
  const result = isObject(payload) && "result" in payload ? payload["result"] : payload;
  const found = findImage(result, 0);
  return found;
}

export function looksLikeFileIdOrUrl(value: string): boolean {
  if (/^https?:\/\//i.test(value)) {
    return true;
  }
  if (value.length >= 8 && /^[A-Za-z0-9._:-]+$/.test(value)) {
    return true;
  }
  return false;
}

export function firstSpaceId(value: unknown): string | null {
  const ids: string[] = [];
  collectSpaceIds(value, ids, 0);
  return ids[0] ?? null;
}

function collectSpaceIds(value: unknown, out: string[], depth: number): void {
  if (depth > 10 || value == null || out.length > 0) {
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      collectSpaceIds(item, out, depth + 1);
      if (out.length > 0) {
        return;
      }
    }
    return;
  }
  if (!isObject(value)) {
    return;
  }
  const id = value["id"] ?? value["space_id"] ?? value["spaceId"];
  if (typeof id === "string" && id.length > 0) {
    const object = value["object"];
    if (
      object === "space" ||
      typeof value["name"] === "string" ||
      typeof value["status"] === "string" ||
      typeof value["state"] === "string" ||
      typeof value["space_id"] === "string"
    ) {
      out.push(id);
      return;
    }
  }
  const preferred = value["spaces"] ?? value["data"] ?? value["items"];
  if (preferred != null) {
    collectSpaceIds(preferred, out, depth + 1);
    if (out.length > 0) {
      return;
    }
  }
  for (const child of Object.values(value)) {
    collectSpaceIds(child, out, depth + 1);
    if (out.length > 0) {
      return;
    }
  }
}

async function mcpRpc(
  backend: HttpBackendConfig,
  body: unknown,
  sessionId: string | null,
  protocolVersion: string,
  signal: AbortSignal,
): Promise<{ payload: unknown; sessionId: string | null }> {
  const proxied = await proxyToHttpBackend({
    backend,
    method: "POST",
    body: Buffer.from(JSON.stringify(body)),
    accept: "application/json, text/event-stream",
    contentType: "application/json",
    upstreamSessionId: sessionId,
    protocolVersion,
    signal,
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
  return { payload, sessionId: proxied.mcpSessionId ?? sessionId };
}

function jsonRpcResult(payload: unknown): unknown | null {
  if (!isObject(payload)) {
    return null;
  }
  if (isObject(payload["error"])) {
    return null;
  }
  return payload["result"] ?? null;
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

function findImage(value: unknown, depth: number): LiveAccount["icon"] {
  if (depth > 10 || value == null) {
    return null;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = findImage(item, depth + 1);
      if (found) {
        return found;
      }
    }
    return null;
  }
  if (!isObject(value)) {
    return null;
  }
  const type = typeof value["type"] === "string" ? value["type"] : "";
  const mimeHint =
    (typeof value["mimeType"] === "string" ? value["mimeType"] : null) ??
    (typeof value["mime_type"] === "string" ? value["mime_type"] : null) ??
    (typeof value["media_type"] === "string" ? value["media_type"] : null);
  const dataRaw = value["data"] ?? value["blob"];
  if ((type === "image" || type === "blob" || mimeHint) && typeof dataRaw === "string") {
    const decoded = decodeData(dataRaw);
    const detected = detectLiveImage(decoded, mimeHint ?? undefined);
    if (detected) {
      return detected;
    }
  }
  if (isObject(value["resource"])) {
    const found = findImage(value["resource"], depth + 1);
    if (found) {
      return found;
    }
  }
  if (Array.isArray(value["content"])) {
    const found = findImage(value["content"], depth + 1);
    if (found) {
      return found;
    }
  }
  for (const child of Object.values(value)) {
    if (typeof child === "string" || typeof child === "number" || typeof child === "boolean") {
      continue;
    }
    const found = findImage(child, depth + 1);
    if (found) {
      return found;
    }
  }
  return null;
}

function decodeData(raw: string): Buffer {
  const trimmed = raw.trim();
  const comma = trimmed.indexOf(",");
  if (trimmed.startsWith("data:") && comma >= 0) {
    return Buffer.from(trimmed.slice(comma + 1), "base64");
  }
  return Buffer.from(trimmed, "base64");
}

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
const JPEG = Buffer.from([0xff, 0xd8, 0xff]);
const WEBP = Buffer.from("WEBP");

function detectLiveImage(
  data: Buffer,
  declaredMime?: string,
): { data: Buffer; mime: string } | null {
  if (data.length < 4) {
    return null;
  }
  if (data.length >= 12 && data.subarray(0, 4).equals(PNG)) {
    return { data, mime: "image/png" };
  }
  if (data[0] === JPEG[0] && data[1] === JPEG[1] && data[2] === JPEG[2]) {
    return { data, mime: "image/jpeg" };
  }
  if (
    data.length >= 12 &&
    data.subarray(0, 4).toString("ascii") === "RIFF" &&
    data.subarray(8, 12).equals(WEBP)
  ) {
    return { data, mime: "image/webp" };
  }
  if (data.subarray(0, 4).toString("ascii") === "GIF8") {
    return { data, mime: "image/gif" };
  }
  const head = data.subarray(0, Math.min(data.length, 256)).toString("utf8");
  if (declaredMime?.includes("svg") || /<svg[\s>]/i.test(head)) {
    return { data, mime: "image/svg+xml" };
  }
  if (declaredMime?.startsWith("image/") && data.length > 32) {
    return { data, mime: declaredMime };
  }
  return null;
}

export const LIVE_ICON_MAX_BYTES = 5 * 1024 * 1024;
const FILE_REF = /^[A-Za-z0-9][A-Za-z0-9._-]{0,200}$/;

/** Read a response body with a hard byte cap. Returns null if it exceeds the cap. */
async function readCapped(res: Response, maxBytes: number): Promise<Buffer | null> {
  const declared = Number(res.headers.get("content-length") ?? "0");
  if (Number.isFinite(declared) && declared > maxBytes) {
    await res.body?.cancel().catch(() => undefined);
    return null;
  }
  if (!res.body) {
    return Buffer.alloc(0);
  }
  const chunks: Buffer[] = [];
  let size = 0;
  const reader = res.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) {
      break;
    }
    size += value.byteLength;
    if (size > maxBytes) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks);
}

/**
 * Validate fetched avatar bytes: the declared content-type must be image/*
 * (or absent/octet-stream, in which case the magic bytes decide), the payload
 * must be within the size cap, and the bytes must look like a supported image.
 */
export function validateLiveIcon(
  data: Buffer,
  contentType: string | null | undefined,
): LiveAccount["icon"] {
  if (data.length === 0 || data.length > LIVE_ICON_MAX_BYTES) {
    return null;
  }
  const mime = (contentType ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
  if (mime && !mime.startsWith("image/") && mime !== "application/octet-stream") {
    return null;
  }
  const detected = detectLiveImage(data, mime || undefined);
  if (!detected || !detected.mime.startsWith("image/")) {
    return null;
  }
  return detected;
}

async function fetchIconViaSpaceHelper(
  user: UserConfig,
  spaceId: string,
  fileId: string,
  signal: AbortSignal,
): Promise<LiveAccount["icon"]> {
  const control = user.spaceControl;
  if (!control?.url || !control.token) {
    return null;
  }
  if (!FILE_REF.test(spaceId) || !FILE_REF.test(fileId)) {
    return null;
  }
  try {
    const base = control.url.replace(/\/+$/, "");
    const res = await fetch(
      `${base}/files/${encodeURIComponent(spaceId)}/${encodeURIComponent(fileId)}`,
      {
        headers: { authorization: `Bearer ${control.token}` },
        redirect: "error",
        signal,
      },
    );
    if (!res.ok) {
      await res.body?.cancel().catch(() => undefined);
      return null;
    }
    const data = await readCapped(res, LIVE_ICON_MAX_BYTES);
    if (!data) {
      return null;
    }
    return validateLiveIcon(data, res.headers.get("content-type"));
  } catch {
    return null;
  }
}

async function fetchImageUrl(
  url: string,
  signal: AbortSignal,
): Promise<LiveAccount["icon"]> {
  try {
    const res = await fetch(url, { signal, redirect: "follow" });
    if (!res.ok) {
      return null;
    }
    const buf = await readCapped(res, LIVE_ICON_MAX_BYTES);
    if (!buf) {
      return null;
    }
    return validateLiveIcon(buf, res.headers.get("content-type"));
  } catch {
    return null;
  }
}
