import type {
  JsonRpcMessage,
  JsonRpcRequest,
  JsonRpcResponse,
  UserConfig,
} from "../types.js";
import { isObject } from "../util.js";
import { isJsonRpcRequest, jsonRpcError } from "./jsonrpc.js";

export const PROTECTED_SPACE_MESSAGE =
  "Access to protected personal space is disabled by gateway policy.";

const HANDSHAKE_METHODS = new Set([
  "initialize",
  "notifications/initialized",
  "ping",
]);

const SPACE_LIST_KEYS = new Set(["data", "spaces", "items"]);

const COUNT_KEYS = ["total", "count"] as const;

export function protectedSpaceIdSet(
  user: UserConfig | undefined,
): Set<string> {
  const ids = user?.spaceControl?.protectedSpaceIds;
  if (!ids || ids.length === 0) {
    return new Set();
  }
  return new Set(ids.filter((id) => id.length > 0));
}

export function stringReferencesProtectedSpace(
  value: string,
  ids: Set<string>,
): boolean {
  if (ids.size === 0 || value.length === 0) {
    return false;
  }
  if (ids.has(value)) {
    return true;
  }
  const parts = value.split(/[^A-Za-z0-9._-]+/);
  for (const part of parts) {
    if (part.length > 0 && ids.has(part)) {
      return true;
    }
  }
  return false;
}

export function valueReferencesProtectedSpace(
  value: unknown,
  ids: Set<string>,
  depth = 0,
): boolean {
  if (ids.size === 0 || depth > 12 || value == null) {
    return false;
  }
  if (typeof value === "string") {
    return stringReferencesProtectedSpace(value, ids);
  }
  if (typeof value === "number" || typeof value === "boolean") {
    return false;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      if (valueReferencesProtectedSpace(item, ids, depth + 1)) {
        return true;
      }
    }
    return false;
  }
  if (!isObject(value)) {
    return false;
  }
  for (const nested of Object.values(value)) {
    if (valueReferencesProtectedSpace(nested, ids, depth + 1)) {
      return true;
    }
  }
  return false;
}

export function messageReferencesProtectedSpace(
  message: JsonRpcMessage,
  ids: Set<string>,
): boolean {
  if (ids.size === 0 || !("method" in message)) {
    return false;
  }
  if (HANDSHAKE_METHODS.has(message.method)) {
    return false;
  }
  const params = "params" in message ? message.params : undefined;
  if (params === undefined) {
    return false;
  }
  if (message.method === "tools/call" && isObject(params)) {
    if (valueReferencesProtectedSpace(params["arguments"], ids)) {
      return true;
    }
  }
  return valueReferencesProtectedSpace(params, ids);
}

export function protectedSpaceResponse(request: JsonRpcRequest): JsonRpcResponse {
  if (request.method === "tools/call") {
    return {
      jsonrpc: "2.0",
      id: request.id,
      result: {
        content: [{ type: "text", text: PROTECTED_SPACE_MESSAGE }],
        isError: true,
      },
    };
  }
  return jsonRpcError(request.id, -32001, PROTECTED_SPACE_MESSAGE);
}

export function partitionProtectedMessages(
  messages: JsonRpcMessage[],
  ids: Set<string>,
): {
  allowed: JsonRpcMessage[];
  blockedResults: JsonRpcResponse[];
  blockedRequests: JsonRpcRequest[];
} {
  const allowed: JsonRpcMessage[] = [];
  const blockedResults: JsonRpcResponse[] = [];
  const blockedRequests: JsonRpcRequest[] = [];
  if (ids.size === 0) {
    return { allowed: messages, blockedResults, blockedRequests };
  }
  for (const message of messages) {
    if (!messageReferencesProtectedSpace(message, ids)) {
      allowed.push(message);
      continue;
    }
    if (isJsonRpcRequest(message)) {
      blockedRequests.push(message);
      blockedResults.push(protectedSpaceResponse(message));
    }
  }
  return { allowed, blockedResults, blockedRequests };
}

export function mergeJsonRpcPayloads(
  wasBatch: boolean,
  original: JsonRpcMessage[],
  blockedResults: JsonRpcResponse[],
  upstream: unknown,
): unknown {
  if (blockedResults.length === 0) {
    return wasBatch && upstream != null && !Array.isArray(upstream)
      ? [upstream]
      : upstream;
  }
  const byId = new Map<string, JsonRpcResponse>();
  for (const item of blockedResults) {
    byId.set(idKey(item.id), item);
  }
  const upstreamList = Array.isArray(upstream)
    ? upstream
    : upstream != null
      ? [upstream]
      : [];
  for (const item of upstreamList) {
    if (isObject(item) && "id" in item && ("result" in item || "error" in item)) {
      byId.set(idKey(item["id"]), item as JsonRpcResponse);
    }
  }
  const merged: JsonRpcResponse[] = [];
  for (const message of original) {
    if (!isJsonRpcRequest(message)) {
      continue;
    }
    const hit = byId.get(idKey(message.id));
    if (hit) {
      merged.push(hit);
    }
  }
  if (wasBatch) {
    return merged;
  }
  return merged[0] ?? blockedResults[0] ?? upstream;
}

export function payloadMayContainProtectedId(
  value: unknown,
  ids: Set<string>,
): boolean {
  if (ids.size === 0) {
    return false;
  }
  let haystack: string;
  if (typeof value === "string") {
    haystack = value;
  } else {
    try {
      haystack = JSON.stringify(value) ?? "";
    } catch {
      return true;
    }
  }
  for (const id of ids) {
    if (id.length > 0 && haystack.includes(id)) {
      return true;
    }
  }
  return false;
}

export function filterProtectedSpaces(
  value: unknown,
  ids: Set<string>,
): unknown {
  if (ids.size === 0 || !payloadMayContainProtectedId(value, ids)) {
    return value;
  }
  return rewrite(value, ids, 0);
}

export function transformSseEvent(raw: string, ids: Set<string>): string {
  if (ids.size === 0 || !payloadMayContainProtectedId(raw, ids)) {
    return raw;
  }
  const lines = raw.split(/\r?\n/);
  const dataLines: string[] = [];
  const other: string[] = [];
  for (const line of lines) {
    if (line.startsWith("data:")) {
      let payload = line.slice(5);
      if (payload.startsWith(" ")) {
        payload = payload.slice(1);
      }
      dataLines.push(payload);
    } else {
      other.push(line);
    }
  }
  if (dataLines.length === 0) {
    return raw;
  }
  const blob = dataLines.join("\n");
  if (blob.length === 0) {
    return raw;
  }
  try {
    const parsed: unknown = JSON.parse(blob);
    const filtered = filterProtectedSpaces(parsed, ids);
    if (filtered === parsed) {
      return raw;
    }
    const dataLine = `data: ${JSON.stringify(filtered)}`;
    return [...other, dataLine].join("\n");
  } catch {
    return other.length > 0 ? other.join("\n") : ": omitted";
  }
}

export function consumeSseFrames(
  buffer: string,
  transformEvent: (raw: string) => string,
): { emitted: string; rest: string } {
  let emitted = "";
  let rest = buffer;
  while (true) {
    const match = /\r?\n\r?\n/.exec(rest);
    if (!match || match.index === undefined) {
      break;
    }
    const raw = rest.slice(0, match.index);
    const sep = match[0];
    rest = rest.slice(match.index + sep.length);
    const transformed = transformEvent(raw);
    if (transformed === raw) {
      emitted += raw + sep;
    } else {
      emitted += transformed + "\n\n";
    }
  }
  return { emitted, rest };
}

export function transformSseDocumentWith(
  text: string,
  transformEvent: (raw: string) => string,
): string {
  const { emitted, rest } = consumeSseFrames(text, transformEvent);
  if (rest.length === 0) {
    return emitted;
  }
  const tail = transformEvent(rest);
  if (tail.length === 0) {
    return emitted;
  }
  return emitted + tail + (/\r?\n\r?\n$/.test(tail) ? "" : "\n\n");
}

export function transformSseDocument(text: string, ids: Set<string>): string {
  if (ids.size === 0 || !payloadMayContainProtectedId(text, ids)) {
    return text;
  }
  return transformSseDocumentWith(text, (raw) => transformSseEvent(raw, ids));
}

function rewrite(value: unknown, ids: Set<string>, depth: number): unknown {
  if (depth > 14 || value == null) {
    return value;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (
      trimmed.length >= 2 &&
      trimmed.length < 5_000_000 &&
      (trimmed.startsWith("{") || trimmed.startsWith("["))
    ) {
      try {
        const parsed: unknown = JSON.parse(value);
        const filtered = rewrite(parsed, ids, depth + 1);
        if (filtered === parsed) {
          return value;
        }
        return JSON.stringify(filtered);
      } catch {
        return value;
      }
    }
    return value;
  }
  if (Array.isArray(value)) {
    let changed = false;
    const next: unknown[] = [];
    for (const item of value) {
      if (isProtectedSpaceEntry(item, ids)) {
        changed = true;
        continue;
      }
      const mapped = rewrite(item, ids, depth + 1);
      if (mapped !== item) {
        changed = true;
      }
      next.push(mapped);
    }
    return changed ? next : value;
  }
  if (!isObject(value)) {
    return value;
  }
  let changed = false;
  const out: Record<string, unknown> = {};
  let listBefore = -1;
  let listAfter = -1;
  for (const [key, nested] of Object.entries(value)) {
    if (Array.isArray(nested)) {
      const before = nested.length;
      const mapped = rewrite(nested, ids, depth + 1);
      out[key] = mapped;
      if (mapped !== nested) {
        changed = true;
        if (
          SPACE_LIST_KEYS.has(key) &&
          Array.isArray(mapped) &&
          looksLikeSpaceList(nested)
        ) {
          listBefore = before;
          listAfter = mapped.length;
        }
      }
    } else {
      const mapped = rewrite(nested, ids, depth + 1);
      out[key] = mapped;
      if (mapped !== nested) {
        changed = true;
      }
    }
  }
  if (listBefore >= 0 && listAfter >= 0 && listBefore !== listAfter) {
    applyCountAdjustment(out, listBefore - listAfter, listBefore);
    changed = true;
  }
  return changed ? out : value;
}

function looksLikeSpaceList(value: unknown[]): boolean {
  for (const item of value) {
    if (!isObject(item)) {
      continue;
    }
    if (
      typeof item["id"] === "string" ||
      typeof item["space_id"] === "string" ||
      typeof item["spaceId"] === "string"
    ) {
      return true;
    }
  }
  return false;
}

function isProtectedSpaceEntry(value: unknown, ids: Set<string>): boolean {
  if (!isObject(value)) {
    return false;
  }
  const candidates = [
    value["id"],
    value["space_id"],
    value["spaceId"],
    value["space"],
  ];
  for (const candidate of candidates) {
    if (typeof candidate === "string" && ids.has(candidate)) {
      return true;
    }
  }
  return false;
}

function applyCountAdjustment(
  obj: Record<string, unknown>,
  removed: number,
  originalLen: number,
): void {
  if (removed <= 0) {
    return;
  }
  for (const key of COUNT_KEYS) {
    const n = obj[key];
    if (typeof n === "number" && (n === originalLen || n > originalLen)) {
      obj[key] = Math.max(0, n - removed);
    }
  }
  const pagination = obj["pagination"];
  if (isObject(pagination)) {
    const next = { ...pagination };
    applyCountAdjustment(next, removed, originalLen);
    obj["pagination"] = next;
  }
}

function idKey(id: unknown): string {
  return `${typeof id}:${String(id)}`;
}
