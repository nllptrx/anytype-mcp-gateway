import type { IncomingMessage } from "node:http";

export class BodyLimitError extends Error {
  constructor(message = "request body too large") {
    super(message);
    this.name = "BodyLimitError";
  }
}

/**
 * Extra bytes we will still consume after crossing `maxBytes`.
 * Avoids `req.destroy()` (which RSTs the TCP socket and makes reverse
 * proxies such as cloudflared return 502) while bounding memory/time
 * if a client never stops sending.
 */
const DRAIN_HARD_CAP = 32 * 1024 * 1024;

function contentLengthOf(req: IncomingMessage): number | null {
  const raw = req.headers["content-length"];
  if (typeof raw !== "string") {
    return null;
  }
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

export function readBody(req: IncomingMessage, maxBytes: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let overLimit = false;
    let settled = false;

    const declared = contentLengthOf(req);
    if (declared !== null && declared > maxBytes) {
      overLimit = true;
    }

    const settle = (err?: Error, buf?: Buffer) => {
      if (settled) {
        return;
      }
      settled = true;
      req.off("data", onData);
      req.off("end", onEnd);
      req.off("error", onErr);
      if (err) {
        reject(err);
      } else {
        resolve(buf ?? Buffer.alloc(0));
      }
    };

    const onData = (chunk: Buffer | string) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      size += buf.length;
      if (overLimit || size > maxBytes) {
        overLimit = true;
        chunks.length = 0;
        if (size > DRAIN_HARD_CAP) {
          req.removeListener("data", onData);
          req.resume();
          settle(new BodyLimitError());
        }
        return;
      }
      chunks.push(buf);
    };

    const onEnd = () => {
      if (overLimit) {
        settle(new BodyLimitError());
        return;
      }
      settle(undefined, Buffer.concat(chunks, size));
    };

    const onErr = (err: Error) => settle(err);

    req.on("data", onData);
    req.on("end", onEnd);
    req.on("error", onErr);
  });
}

export function parseJsonBody(buf: Buffer): unknown {
  if (buf.length === 0) {
    return null;
  }
  return JSON.parse(buf.toString("utf8"));
}

export function parseForm(buf: Buffer): Record<string, string> {
  const params = new URLSearchParams(buf.toString("utf8"));
  const out: Record<string, string> = {};
  for (const [k, v] of params.entries()) {
    out[k] = v;
  }
  return out;
}
