import type { IncomingMessage } from "node:http";
import { BodyLimitError, readBody } from "./body.js";

export type MultipartFile = {
  fieldName: string;
  filename: string;
  mime: string;
  data: Buffer;
};

export type MultipartResult = {
  fields: Record<string, string>;
  files: MultipartFile[];
};

export async function parseMultipart(
  req: IncomingMessage,
  maxBytes: number,
): Promise<MultipartResult> {
  const ct = req.headers["content-type"] ?? "";
  const match = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(ct);
  const boundary = match?.[1] ?? match?.[2];
  if (!boundary) {
    throw new Error("missing multipart boundary");
  }
  // readBody drains oversized payloads instead of destroying the socket,
  // so callers can still flush a 413 through reverse proxies.
  const body = await readBody(req, maxBytes + 4096);
  if (body.length > maxBytes + 4096) {
    throw new BodyLimitError();
  }
  return splitMultipart(body, boundary, maxBytes);
}

export function splitMultipart(
  body: Buffer,
  boundary: string,
  maxFileBytes: number,
): MultipartResult {
  const delim = Buffer.from(`--${boundary}`);
  const fields: Record<string, string> = {};
  const files: MultipartFile[] = [];
  let start = indexOf(body, delim, 0);
  if (start < 0) {
    return { fields, files };
  }
  start += delim.length;
  while (start < body.length) {
    if (body[start] === 45 && body[start + 1] === 45) {
      break;
    }
    if (body[start] === 13) {
      start += 1;
    }
    if (body[start] === 10) {
      start += 1;
    }
    const next = indexOf(body, delim, start);
    if (next < 0) {
      break;
    }
    let part = body.subarray(start, next);
    if (part.length >= 2 && part[part.length - 2] === 13 && part[part.length - 1] === 10) {
      part = part.subarray(0, part.length - 2);
    } else if (part.length >= 1 && part[part.length - 1] === 10) {
      part = part.subarray(0, part.length - 1);
    }
    parsePart(part, fields, files, maxFileBytes);
    start = next + delim.length;
  }
  return { fields, files };
}

function parsePart(
  part: Buffer,
  fields: Record<string, string>,
  files: MultipartFile[],
  maxFileBytes: number,
): void {
  const split = indexOf(part, Buffer.from("\r\n\r\n"), 0);
  const splitLf = split < 0 ? indexOf(part, Buffer.from("\n\n"), 0) : split;
  if (splitLf < 0) {
    return;
  }
  const headerEnd = split >= 0 ? split : splitLf;
  const headerSep = split >= 0 ? 4 : 2;
  const header = part.subarray(0, headerEnd).toString("utf8");
  const content = part.subarray(headerEnd + headerSep);
  const disp = /content-disposition:\s*form-data;([^]+?)(?:\r?\n|$)/i.exec(header);
  if (!disp) {
    return;
  }
  const nameMatch = /name="([^"]+)"/i.exec(disp[1] ?? "");
  const fileMatch = /filename="([^"]*)"/i.exec(disp[1] ?? "");
  const name = nameMatch?.[1];
  if (!name) {
    return;
  }
  if (fileMatch) {
    if (content.length > maxFileBytes) {
      throw new BodyLimitError("uploaded file too large");
    }
    const mimeMatch = /content-type:\s*([^\r\n]+)/i.exec(header);
    files.push({
      fieldName: name,
      filename: fileMatch[1] ?? "upload",
      mime: mimeMatch?.[1]?.trim() ?? "application/octet-stream",
      data: Buffer.from(content),
    });
    return;
  }
  fields[name] = content.toString("utf8");
}

function indexOf(haystack: Buffer, needle: Buffer, from: number): number {
  return haystack.indexOf(needle, from);
}
