import { createHash } from "node:crypto";
import { createReadStream, existsSync, readFileSync, statSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { extname, join, resolve, sep } from "node:path";

/**
 * Public URL for a static file with a short content hash query param so
 * reverse-proxy caches (Cloudflare 24h) pick up new CSS after deploys.
 */
export function hashedPublicPath(publicDir: string, urlPath: string): string {
  const path = urlPath.startsWith("/") ? urlPath : `/${urlPath}`;
  const relative = path.replace(/^\/+/, "");
  const abs = resolve(join(publicDir, relative));
  const root = resolve(publicDir);
  if (abs !== root && !abs.startsWith(root + sep)) {
    return path;
  }
  try {
    const data = readFileSync(abs);
    const hash = createHash("sha256").update(data).digest("hex").slice(0, 12);
    return `${path}?v=${hash}`;
  } catch {
    return path;
  }
}

const TYPES: Record<string, string> = {
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".webmanifest": "application/manifest+json",
  ".js": "text/javascript; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
};

export function sendPublicFile(
  publicDir: string,
  reqPath: string,
  res: ServerResponse,
  _req: IncomingMessage,
): boolean {
  const relative = reqPath.replace(/^\/+/, "");
  const abs = resolve(join(publicDir, relative));
  const root = resolve(publicDir);
  if (abs !== root && !abs.startsWith(root + sep)) {
    return false;
  }
  if (!existsSync(abs) || !statSync(abs).isFile()) {
    return false;
  }
  const type = TYPES[extname(abs).toLowerCase()] ?? "application/octet-stream";
  res.writeHead(200, {
    "content-type": type,
    "cache-control": "public, max-age=86400",
  });
  createReadStream(abs).pipe(res);
  return true;
}
