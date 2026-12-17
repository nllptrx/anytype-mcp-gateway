import type { IncomingMessage, ServerResponse } from "node:http";
import type { HttpBackendConfig } from "../types.js";
import { header } from "../util.js";

export type ProxyResult = {
  status: number;
  contentType: string | null;
  mcpSessionId: string | null;
  protocolVersion: string | null;
  body: Buffer;
  streamed: boolean;
};

export async function proxyToHttpBackend(input: {
  backend: HttpBackendConfig;
  method: string;
  body?: Buffer | null;
  accept?: string;
  contentType?: string;
  upstreamSessionId?: string | null;
  protocolVersion?: string | null;
  lastEventId?: string | null;
  extraHeaders?: Record<string, string>;
  signal?: AbortSignal;
  pipeTo?: ServerResponse;
}): Promise<ProxyResult> {
  const headers = new Headers();
  headers.set("accept", input.accept ?? "application/json, text/event-stream");
  if (input.contentType) {
    headers.set("content-type", input.contentType);
  } else if (input.body && input.body.length > 0) {
    headers.set("content-type", "application/json");
  }
  if (input.upstreamSessionId) {
    headers.set("mcp-session-id", input.upstreamSessionId);
  }
  if (input.protocolVersion) {
    headers.set("mcp-protocol-version", input.protocolVersion);
  }
  if (input.lastEventId) {
    headers.set("last-event-id", input.lastEventId);
  }
  if (input.backend.authorization) {
    headers.set("authorization", input.backend.authorization);
  }
  if (input.extraHeaders) {
    for (const [k, v] of Object.entries(input.extraHeaders)) {
      headers.set(k, v);
    }
  }

  const init: RequestInit = {
    method: input.method,
    headers,
    signal: input.signal,
  };
  if (input.body && input.method !== "GET" && input.method !== "HEAD") {
    init.body = new Uint8Array(input.body);
  }

  const response = await fetch(input.backend.url, init);
  const contentType = response.headers.get("content-type");
  const mcpSessionId =
    response.headers.get("mcp-session-id") ??
    response.headers.get("Mcp-Session-Id");
  const protocolVersion =
    response.headers.get("mcp-protocol-version") ??
    response.headers.get("MCP-Protocol-Version");

  const isSse = (contentType ?? "").includes("text/event-stream");
  if (isSse && input.pipeTo) {
    const dest = input.pipeTo;
    if (!dest.headersSent) {
      dest.writeHead(response.status, {
        "content-type": contentType ?? "text/event-stream",
        "cache-control": "no-cache, no-transform",
        connection: "keep-alive",
        "x-accel-buffering": "no",
        ...(mcpSessionId ? { "mcp-session-id": mcpSessionId } : {}),
        ...(protocolVersion ? { "mcp-protocol-version": protocolVersion } : {}),
      });
    }
    if (response.body) {
      const reader = response.body.getReader();
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) {
            break;
          }
          if (value) {
            dest.write(Buffer.from(value));
          }
        }
      } finally {
        reader.releaseLock();
        dest.end();
      }
    } else {
      dest.end();
    }
    return {
      status: response.status,
      contentType,
      mcpSessionId,
      protocolVersion,
      body: Buffer.alloc(0),
      streamed: true,
    };
  }

  const buf = Buffer.from(await response.arrayBuffer());
  return {
    status: response.status,
    contentType,
    mcpSessionId,
    protocolVersion,
    body: buf,
    streamed: false,
  };
}

export function acceptHeader(req: IncomingMessage): string {
  return header(req, "accept") ?? "";
}

export function wantsSse(req: IncomingMessage): boolean {
  return acceptHeader(req).includes("text/event-stream");
}

export function wantsJson(req: IncomingMessage): boolean {
  const a = acceptHeader(req);
  return a.includes("application/json") || a.includes("*/*") || a === "";
}
