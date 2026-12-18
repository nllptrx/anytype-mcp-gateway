import type { IncomingMessage } from "node:http";
import { mkdir, open } from "node:fs/promises";
import { dirname } from "node:path";

const SECRET_KEY =
  /pass(word)?|secret|token|authorization|api[_-]?key|refresh|bearer|cookie|verifier|challenge|invite/i;

export function nowMs(): number {
  return Date.now();
}

export function iso(ts = Date.now()): string {
  return new Date(ts).toISOString();
}

export function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function header(req: IncomingMessage, name: string): string | undefined {
  const raw = req.headers[name.toLowerCase()];
  if (Array.isArray(raw)) {
    return raw[0];
  }
  return raw;
}

export function clientIp(
  req: IncomingMessage,
  trustProxy: boolean,
): string | null {
  if (trustProxy) {
    const forwarded = header(req, "x-forwarded-for");
    if (forwarded) {
      const first = forwarded.split(",")[0]?.trim();
      if (first) {
        return first;
      }
    }
    const cf = header(req, "cf-connecting-ip");
    if (cf) {
      return cf;
    }
  }
  return req.socket.remoteAddress ?? null;
}

export function forwardedProto(
  req: IncomingMessage,
  trustProxy: boolean,
): string | null {
  if (!trustProxy) {
    return null;
  }
  const proto = header(req, "x-forwarded-proto");
  return proto?.split(",")[0]?.trim() ?? null;
}

export function jsonClone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

export function redactValue(key: string, value: unknown): unknown {
  if (SECRET_KEY.test(key)) {
    return "[redacted]";
  }
  if (Array.isArray(value)) {
    return value.map((item, index) => redactValue(String(index), item));
  }
  if (isObject(value)) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = redactValue(k, v);
    }
    return out;
  }
  if (typeof value === "string" && looksLikeSecret(value)) {
    return "[redacted]";
  }
  return value;
}

export function looksLikeSecret(value: string): boolean {
  if (value.startsWith("scrypt$") || value.startsWith("sha256$")) {
    return true;
  }
  if (/^Bearer\s+\S+/i.test(value)) {
    return true;
  }
  return false;
}

export function extractToolName(params: unknown): string | null {
  if (!isObject(params)) {
    return null;
  }
  if (typeof params["name"] === "string") {
    return params["name"];
  }
  return null;
}

export function extractSpaces(params: unknown): {
  spaceId: string | null;
  spaces: string[];
} {
  const spaces = new Set<string>();
  walkSpaces(params, spaces);
  const list = [...spaces];
  return { spaceId: list[0] ?? null, spaces: list };
}

function walkSpaces(value: unknown, out: Set<string>, depth = 0): void {
  if (depth > 8 || value == null) {
    return;
  }
  if (typeof value === "string") {
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      walkSpaces(item, out, depth + 1);
    }
    return;
  }
  if (!isObject(value)) {
    return;
  }
  for (const [key, nested] of Object.entries(value)) {
    if (
      (key === "space_id" ||
        key === "spaceId" ||
        key === "space" ||
        key === "spaceId") &&
      typeof nested === "string" &&
      nested.length > 0 &&
      nested.length < 200
    ) {
      out.add(nested);
    } else if (key === "spaces" && Array.isArray(nested)) {
      for (const item of nested) {
        if (typeof item === "string") {
          out.add(item);
        } else if (isObject(item) && typeof item["id"] === "string") {
          out.add(item["id"]);
        }
      }
    } else {
      walkSpaces(nested, out, depth + 1);
    }
  }
}

export function classifyAction(
  method: string | null,
  toolName: string | null,
): "read" | "write" | "auth" | "other" {
  if (!method) {
    return "other";
  }
  if (method.startsWith("auth.") || method.startsWith("admin.")) {
    return "auth";
  }
  if (method === "initialize" || method === "notifications/initialized") {
    return "other";
  }
  if (
    method.endsWith("/list") ||
    method.endsWith("/get") ||
    method.endsWith("/read") ||
    method === "ping" ||
    method === "resources/templates/list" ||
    method === "completion/complete"
  ) {
    return "read";
  }
  if (method === "tools/call") {
    const name = (toolName ?? "").toLowerCase();
    if (
      /(create|update|delete|remove|write|set|move|insert|patch|add|edit|destroy|put)/.test(
        name,
      )
    ) {
      return "write";
    }
    if (/(get|list|search|find|read|query|show|export|whoami|fetch)/.test(name)) {
      return "read";
    }
    return "other";
  }
  if (method.startsWith("notifications/")) {
    return "other";
  }
  return "other";
}

export async function ensureDir(path: string, mode = 0o700): Promise<void> {
  await mkdir(path, { recursive: true, mode });
}

export async function writeFileAtomic(
  path: string,
  data: string | Buffer,
  mode = 0o600,
): Promise<void> {
  await ensureDir(dirname(path));
  const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
  const handle = await open(tmp, "w", mode);
  try {
    await handle.writeFile(data);
    await handle.sync();
  } finally {
    await handle.close();
  }
  const { rename, chmod } = await import("node:fs/promises");
  await rename(tmp, path);
  await chmod(path, mode).catch(() => undefined);
}

export function parseCookies(headerValue: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!headerValue) {
    return out;
  }
  for (const part of headerValue.split(";")) {
    const idx = part.indexOf("=");
    if (idx < 0) {
      continue;
    }
    const key = part.slice(0, idx).trim();
    const value = part.slice(idx + 1).trim();
    if (!key) {
      continue;
    }
    try {
      out[key] = decodeURIComponent(value);
    } catch {
      out[key] = value;
    }
  }
  return out;
}

export function formatByteSize(bytes: number): string {
  const mib = 1024 * 1024;
  if (bytes >= mib && bytes % mib === 0) {
    return `${bytes / mib} MiB`;
  }
  if (bytes >= 1024 && bytes % 1024 === 0) {
    return `${bytes / 1024} KB`;
  }
  if (bytes >= mib) {
    return `${(bytes / mib).toFixed(1)} MiB`;
  }
  if (bytes >= 1024) {
    return `${Math.round(bytes / 1024)} KB`;
  }
  return `${bytes} bytes`;
}

export function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

export function originFromUrl(url: string): string | null {
  try {
    const parsed = new URL(url);
    return parsed.origin;
  } catch {
    return null;
  }
}
