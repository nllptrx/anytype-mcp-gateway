import type { IncomingMessage } from "node:http";

export class BodyLimitError extends Error {
  constructor(message = "request body too large") {
    super(message);
    this.name = "BodyLimitError";
  }
}

export function readBody(req: IncomingMessage, maxBytes: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    const onData = (chunk: Buffer | string) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      size += buf.length;
      if (size > maxBytes) {
        req.off("data", onData);
        req.off("end", onEnd);
        req.off("error", onErr);
        reject(new BodyLimitError());
        req.destroy();
        return;
      }
      chunks.push(buf);
    };
    const onEnd = () => resolve(Buffer.concat(chunks));
    const onErr = (err: Error) => reject(err);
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
