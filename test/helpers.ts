import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hashApiToken, hashPassword, randomToken } from "../src/crypto.js";
import { parseConfig } from "../src/config.js";
import { startGateway, type Gateway } from "../src/http/server.js";
import type { AppConfig } from "../src/types.js";

export const PNG_1x1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

export function pngOfSize(bytes: number): Buffer {
  if (bytes < PNG_1x1.length) {
    throw new Error(`pngOfSize requires at least ${PNG_1x1.length} bytes`);
  }
  return Buffer.concat([PNG_1x1, Buffer.alloc(bytes - PNG_1x1.length)]);
}

export type MockMcpProfile = {
  name?: string;
  global_name?: string;
  icon_image?: string;
  iconBytes?: Buffer;
  iconMime?: string;
  fail?: boolean;
  /** Mimic real anytype-mcp: API-download-file saves to disk and returns only a path. */
  downloadReturnsPath?: boolean;
};

export type MockMcp = {
  url: string;
  label: string;
  requests: unknown[];
  profile: MockMcpProfile | null;
  close: () => Promise<void>;
};

export type MockSpace = {
  id: string;
  name: string;
  status: string;
  state?: string;
  account_status?: string;
  accountStatus?: string;
};

export type MockHelper = {
  url: string;
  token: string;
  label: string;
  spaces: Map<string, MockSpace>;
  listMode: "ok" | "empty" | "drop";
  joinMode: "ok" | "drop";
  leaveMode: "ok" | "drop";
  lastJoin?: string;
  /** Files served at GET /files/{space}/{file}: key `${space}/${file}`. */
  files: Map<string, { data: Buffer; mime: string }>;
  fileRequests: string[];
  fileMode: "ok" | "error";
  close: () => Promise<void>;
};

export type TestEnv = {
  dir: string;
  gateway: Gateway;
  url: string;
  config: AppConfig;
  passwords: { alessandro: string; valentina: string; admin: string; guest: string };
  apiToken: string;
  mcpA: MockMcp;
  mcpB: MockMcp;
  helperA: MockHelper;
  helperB: MockHelper;
  close: () => Promise<void>;
};

export async function listen(
  server: ReturnType<typeof createServer>,
): Promise<{ url: string; close: () => Promise<void> }> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  const port = addr && typeof addr === "object" ? addr.port : 0;
  return {
    url: `http://127.0.0.1:${port}`,
    close: () =>
      new Promise((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve())),
      ),
  };
}

export async function readReq(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

function listSpacesPayload(label: string, id: unknown) {
  const spaces = [
    { id: `${label}-home`, name: "Home", space_id: `${label}-home` },
    { id: `${label}-work`, name: "Work", space_id: `${label}-work` },
  ];
  const listing = {
    data: spaces,
    spaces,
    pagination: { total: 2, has_more: false },
  };
  return {
    jsonrpc: "2.0",
    id,
    result: {
      content: [{ type: "text", text: JSON.stringify(listing) }],
      structuredContent: listing,
    },
  };
}

function handleMockMcpMessage(
  state: { label: string; profile: MockMcpProfile | null },
  msg: Record<string, unknown>,
): unknown | null {
  if (!("id" in msg) && typeof msg["method"] === "string") {
    return null;
  }
  const method = msg["method"];
  const id = msg["id"] ?? null;
  const label = state.label;
  if (method === "initialize") {
    if (state.profile?.fail) {
      return {
        jsonrpc: "2.0",
        id,
        error: { code: -32000, message: "upstream failed" },
      };
    }
    return {
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: "2025-03-26",
        capabilities: { tools: {} },
        serverInfo: { name: label, version: "0.0.1" },
      },
    };
  }
  if (method === "tools/list") {
    return {
      jsonrpc: "2.0",
      id,
      result: {
        tools: [
          {
            name: `whoami_${label}`,
            description: "Tenant identity",
            inputSchema: { type: "object" },
          },
        ],
      },
    };
  }
  if (method === "tools/call") {
    const params = msg["params"];
    const name =
      params && typeof params === "object" && !Array.isArray(params)
        ? String((params as { name?: unknown }).name ?? "")
        : "";
    if (name === "API-list-spaces" || name === "list-spaces") {
      return listSpacesPayload(label, id);
    }
    if (name === "API-get-member-me" || name === "get-member-me") {
      if (state.profile?.fail) {
        return {
          jsonrpc: "2.0",
          id,
          error: { code: -32000, message: "upstream failed" },
        };
      }
      if (state.profile) {
        const member = {
          name: state.profile.name,
          global_name: state.profile.global_name,
          icon_image:
            state.profile.icon_image ??
            (state.profile.iconBytes ? "file-avatar" : undefined),
        };
        return {
          jsonrpc: "2.0",
          id,
          result: {
            content: [{ type: "text", text: JSON.stringify(member) }],
            structuredContent: { member },
          },
        };
      }
    }
    if (
      (name === "API-download-file" || name === "download-file") &&
      state.profile?.downloadReturnsPath
    ) {
      const meta = {
        path: "/tmp/anytype-mcp-download-abc123/download",
        filename: "download",
        media_type: state.profile.iconMime ?? "image/png",
        size: state.profile.iconBytes?.length ?? 0,
      };
      return {
        jsonrpc: "2.0",
        id,
        result: { content: [{ type: "text", text: JSON.stringify(meta) }] },
      };
    }
    if (name === "API-download-file" || name === "download-file") {
      if (state.profile?.iconBytes) {
        const mime = state.profile.iconMime ?? "image/png";
        return {
          jsonrpc: "2.0",
          id,
          result: {
            content: [
              {
                type: "image",
                mimeType: mime,
                data: state.profile.iconBytes.toString("base64"),
              },
            ],
          },
        };
      }
    }
    return {
      jsonrpc: "2.0",
      id,
      result: {
        content: [{ type: "text", text: label }],
      },
    };
  }
  return { jsonrpc: "2.0", id, result: {} };
}

export function startMockMcp(label: string): Promise<MockMcp> {
  const state: MockMcp = {
    url: "",
    label,
    requests: [],
    profile: null,
    close: async () => undefined,
  };
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    void (async () => {
      if (req.method === "DELETE") {
        res.writeHead(204);
        res.end();
        return;
      }
      if (req.method === "GET") {
        res.writeHead(200, {
          "content-type": "text/event-stream",
          "mcp-session-id": `up-${label}`,
        });
        res.write(": ok\n\n");
        res.write(
          `event: message\ndata: ${JSON.stringify(listSpacesPayload(label, "sse-get"))}\n\n`,
        );
        res.end();
        return;
      }
      const raw = await readReq(req);
      const body = raw.length ? JSON.parse(raw.toString("utf8")) : {};
      state.requests.push(body);
      const accept = String(req.headers.accept ?? "");
      const asSse =
        accept.includes("text/event-stream") && !accept.includes("application/json");
      const send = (obj: unknown) => {
        if (asSse) {
          const payload = JSON.stringify(obj);
          const frame = `event: message\ndata: ${payload}\n\n`;
          res.writeHead(200, {
            "content-type": "text/event-stream",
            "mcp-session-id": `up-${label}`,
            "content-length": Buffer.byteLength(frame).toString(),
          });
          res.end(frame);
          return;
        }
        res.writeHead(200, {
          "content-type": "application/json",
          "mcp-session-id": `up-${label}`,
        });
        res.end(JSON.stringify(obj));
      };
      if (Array.isArray(body)) {
        const out = body
          .map((item) =>
            item && typeof item === "object" && !Array.isArray(item)
              ? handleMockMcpMessage(state, item as Record<string, unknown>)
              : { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request" } },
          )
          .filter((item) => item != null);
        send(out);
        return;
      }
      const msg =
        body && typeof body === "object" && !Array.isArray(body)
          ? handleMockMcpMessage(state, body as Record<string, unknown>)
          : { jsonrpc: "2.0", id: null, result: {} };
      send(msg ?? { jsonrpc: "2.0", id: null, result: {} });
    })().catch(() => {
      if (!res.headersSent) {
        res.writeHead(500);
      }
      res.end();
    });
  });
  return listen(server).then((l) => {
    state.url = `${l.url}/mcp`;
    state.close = l.close;
    return state;
  });
}

export function startMockHelper(label: string): Promise<MockHelper> {
  const token = randomToken();
  const spaces = new Map<string, MockSpace>([
    [`${label}-home`, { id: `${label}-home`, name: "", status: "ok" }],
    [`${label}-unnamed`, { id: `${label}-unnamed`, name: "", status: "ok" }],
  ]);
  const helper: MockHelper = {
    url: "",
    token,
    label,
    spaces,
    listMode: "ok",
    joinMode: "ok",
    leaveMode: "ok",
    files: new Map(),
    fileRequests: [],
    fileMode: "ok",
    close: async () => undefined,
  };
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    void (async () => {
      const url = new URL(req.url ?? "/", "http://helper.local");
      const send = (status: number, body: unknown) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(body));
      };
      if (req.method === "GET" && url.pathname === "/health") {
        send(200, { status: "ok" });
        return;
      }
      const auth = req.headers.authorization ?? "";
      if (auth !== `Bearer ${token}`) {
        send(401, { error: "unauthorized" });
        return;
      }
      const fileMatch = /^\/files\/([^/]+)\/([^/]+)$/.exec(url.pathname);
      if (req.method === "GET" && fileMatch) {
        const key = `${decodeURIComponent(fileMatch[1] ?? "")}/${decodeURIComponent(fileMatch[2] ?? "")}`;
        helper.fileRequests.push(key);
        const file = helper.files.get(key);
        if (helper.fileMode === "error" || !file) {
          send(helper.fileMode === "error" ? 502 : 404, { error: "file_unavailable" });
          return;
        }
        res.writeHead(200, { "content-type": file.mime, "content-length": String(file.data.length) });
        res.end(file.data);
        return;
      }
      if (req.method === "GET" && url.pathname === "/spaces") {
        if (helper.listMode === "drop") {
          req.socket.destroy();
          return;
        }
        if (helper.listMode === "empty") {
          send(200, { spaces: [] });
          return;
        }
        send(200, { spaces: [...spaces.values()] });
        return;
      }
      if (req.method === "POST" && url.pathname === "/spaces/join") {
        if (helper.joinMode === "drop") {
          req.socket.destroy();
          return;
        }
        const body = JSON.parse((await readReq(req)).toString("utf8") || "{}") as {
          inviteUrl?: string;
        };
        helper.lastJoin = body.inviteUrl;
        const invite = String(body.inviteUrl ?? "");
        if (/pending/i.test(invite)) {
          send(200, {
            status: "pending",
            message: "Join requested. Approve it in Anytype Desktop → Members → Requests.",
            spaceId: `${label}-pending`,
          });
          return;
        }
        const id = `${label}-joined`;
        spaces.set(id, { id, name: "Joined space", status: "ok" });
        send(200, { status: "joined", message: "Joined the space.", spaceId: id });
        return;
      }
      if (req.method === "POST" && url.pathname === "/spaces/leave") {
        if (helper.leaveMode === "drop") {
          req.socket.destroy();
          return;
        }
        const body = JSON.parse((await readReq(req)).toString("utf8") || "{}") as {
          spaceId?: string;
        };
        const id = String(body.spaceId ?? "");
        spaces.delete(id);
        send(200, { ok: true });
        return;
      }
      send(404, { error: "not_found" });
    })().catch(() => {
      res.writeHead(500);
      res.end();
    });
  });
  return listen(server).then((l) => {
    helper.url = l.url;
    helper.close = l.close;
    return helper;
  });
}

export async function startTestEnv(): Promise<TestEnv> {
  const dir = await mkdtemp(join(tmpdir(), "agw-"));
  const passwords = {
    alessandro: "alessandro-pass",
    valentina: "valentina-pass",
    admin: "admin-pass",
    guest: "guest-pass",
  };
  const [hashA, hashV, hashAdmin, hashGuest] = await Promise.all([
    hashPassword(passwords.alessandro),
    hashPassword(passwords.valentina),
    hashPassword(passwords.admin),
    hashPassword(passwords.guest),
  ]);
  const apiToken = randomToken();
  const [mcpA, mcpB, helperA, helperB] = await Promise.all([
    startMockMcp("alessandro"),
    startMockMcp("valentina"),
    startMockHelper("alessandro"),
    startMockHelper("valentina"),
  ]);
  const config = parseConfig({
    listen: { host: "127.0.0.1", port: 0 },
    publicBaseUrl: "http://127.0.0.1",
    allowedOrigins: ["http://127.0.0.1", "https://mcp.example.test"],
    dataDir: dir,
    auditLogPath: join(dir, "audit.jsonl"),
    accessTokenTtlSeconds: 3600,
    trustProxy: false,
    admin: { username: "admin", passwordHash: hashAdmin },
    users: {
      alessandro: {
        passwordHash: hashA,
        displayName: "Alessandro bot",
        apiTokenHashes: [hashApiToken(apiToken)],
        backend: { type: "http", url: mcpA.url },
        spaceControl: {
          url: helperA.url,
          token: helperA.token,
          protectedSpaceIds: ["alessandro-home"],
        },
      },
      valentina: {
        passwordHash: hashV,
        displayName: "Valentina bot",
        backend: { type: "http", url: mcpB.url },
        spaceControl: { url: helperB.url, token: helperB.token },
      },
      guest: {
        passwordHash: hashGuest,
        displayName: "Guest bot",
        backend: { type: "http", url: mcpA.url },
      },
    },
  });
  const gateway = await startGateway(config, { host: "127.0.0.1", port: 0 });
  config.publicBaseUrl = gateway.url;
  return {
    dir,
    gateway,
    url: gateway.url,
    config,
    passwords,
    apiToken,
    mcpA,
    mcpB,
    helperA,
    helperB,
    close: async () => {
      await gateway.close();
      await Promise.all([mcpA.close(), mcpB.close(), helperA.close(), helperB.close()]);
      await rm(dir, { recursive: true, force: true });
    },
  };
}

export async function login(
  env: TestEnv,
  username: "alessandro" | "valentina" | "guest",
): Promise<{
  access: string;
  refresh: string;
  sessionId: string;
  headers: Record<string, string>;
}> {
  const res = await fetch(`${env.url}/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({ username, password: env.passwords[username] }),
  });
  const body = (await res.json()) as {
    access_token: string;
    refresh_token: string;
    session_id: string;
  };
  if (!res.ok) {
    throw new Error(`login failed ${res.status}`);
  }
  return {
    access: body.access_token,
    refresh: body.refresh_token,
    sessionId: body.session_id,
    headers: {
      authorization: `Bearer ${body.access_token}`,
      accept: "application/json",
      "content-type": "application/json",
    },
  };
}

export function cookieFrom(res: Response, name: string): string | null {
  const raw = res.headers.getSetCookie?.() ?? [];
  for (const c of raw) {
    if (c.startsWith(`${name}=`)) {
      return c.split(";")[0] ?? null;
    }
  }
  const fallback = res.headers.get("set-cookie");
  if (fallback?.startsWith(`${name}=`)) {
    return fallback.split(";")[0] ?? null;
  }
  return null;
}
