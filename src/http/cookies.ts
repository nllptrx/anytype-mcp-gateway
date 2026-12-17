import type { IncomingMessage, ServerResponse } from "node:http";
import { parseCookies } from "../util.js";

export const USER_COOKIE = "agw_access";
export const ADMIN_COOKIE = "agw_admin";

export function readCookies(req: IncomingMessage): Record<string, string> {
  const raw = req.headers.cookie;
  return parseCookies(Array.isArray(raw) ? raw.join("; ") : raw);
}

export function setCookie(
  res: ServerResponse,
  name: string,
  value: string,
  opts: {
    maxAge: number;
    secure: boolean;
    path?: string;
    httpOnly?: boolean;
    sameSite?: "Lax" | "Strict" | "None";
  },
): void {
  const parts = [
    `${name}=${encodeURIComponent(value)}`,
    `Path=${opts.path ?? "/"}`,
    `Max-Age=${Math.max(0, Math.floor(opts.maxAge))}`,
    `SameSite=${opts.sameSite ?? "Lax"}`,
  ];
  if (opts.httpOnly !== false) {
    parts.push("HttpOnly");
  }
  if (opts.secure) {
    parts.push("Secure");
  }
  const prev = res.getHeader("Set-Cookie");
  const next = Array.isArray(prev) ? [...prev] : prev ? [String(prev)] : [];
  next.push(parts.join("; "));
  res.setHeader("Set-Cookie", next);
}

export function clearCookie(
  res: ServerResponse,
  name: string,
  secure: boolean,
  path = "/",
): void {
  setCookie(res, name, "", { maxAge: 0, secure, path });
}
