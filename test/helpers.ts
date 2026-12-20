import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hashApiToken, hashPassword, pkceS256, randomToken } from "../src/crypto.js";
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

export type FakeGithubUser = { id: number; login: string };

export type FakeGithub = {
  url: string;
  clientId: string;
  clientSecret: string;
  /** Simulates the user approving on github.com; returns the code GitHub would send back. */
  authorize: (user: FakeGithubUser, challenge: string, redirectUri: string) => string;
  tokenRequests: Array<Record<string, unknown>>;
  close: () => Promise<void>;
};

export async function startFakeGithub(): Promise<FakeGithub> {
  const clientId = "test-client-id";
  const clientSecret = randomToken();
  const codes = new Map<string, { user: FakeGithubUser; challenge: string; redirectUri: string }>();
  const tokens = new Map<string, FakeGithubUser>();
  const tokenRequests: Array<Record<string, unknown>> = [];
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    void (async () => {
      const url = new URL(req.url ?? "/", "http://fake-github");
      const send = (status: number, body: unknown) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(body));
      };
      if (req.method === "POST" && url.pathname === "/login/oauth/access_token") {
        const body = JSON.parse((await readReq(req)).toString("utf8") || "{}") as Record<string, unknown>;
        tokenRequests.push(body);
        const grant = codes.get(String(body["code"] ?? ""));
        codes.delete(String(body["code"] ?? ""));
        if (
          body["client_id"] !== clientId ||
          body["client_secret"] !== clientSecret ||
          !grant ||
          grant.redirectUri !== body["redirect_uri"] ||
          pkceS256(String(body["code_verifier"] ?? "")) !== grant.challenge
        ) {
          send(200, { error: "bad_verification_code" });
          return;
        }
        const token = randomToken();
        tokens.set(token, grant.user);
        send(200, { access_token: token, token_type: "bearer", scope: "read:user" });
        return;
      }
      if (req.method === "GET" && url.pathname === "/user") {
        const auth = /^Bearer (.+)$/.exec(req.headers.authorization ?? "");
        const user = auth ? tokens.get(auth[1] ?? "") : undefined;
        if (!user) {
          send(401, { message: "Bad credentials" });
          return;
        }
        send(200, { id: user.id, login: user.login, name: "Should Not Be Echoed" });
        return;
      }
      send(404, { message: "Not Found" });
    })().catch(() => {
      res.writeHead(500);
      res.end();
    });
  });
  const l = await listen(server);
  return {
    url: l.url,
    clientId,
    clientSecret,
    tokenRequests,
    authorize: (user, challenge, redirectUri) => {
      const code = randomToken();
      codes.set(code, { user, challenge, redirectUri });
      return code;
    },
    close: l.close,
  };
}

export type TestEnvOptions = {
  /** Enable GitHub login against a fake GitHub server. */
  github?: {
    bootstrapAdmins?: string;
    block?: Record<string, unknown>;
  };
  /** Reuse an existing data directory (it is still removed on close). */
  dir?: string;
};

export type TestEnv = {
  dir: string;
  github: FakeGithub | null;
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

export async function startTestEnv(opts: TestEnvOptions = {}): Promise<TestEnv> {
  const dir = opts.dir ?? (await mkdtemp(join(tmpdir(), "agw-")));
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
  const github = opts.github ? await startFakeGithub() : null;
  const configEnv = github
    ? {
        GITHUB_CLIENT_ID: github.clientId,
        GITHUB_CLIENT_SECRET: github.clientSecret,
        GITHUB_BOOTSTRAP_ADMINS: opts.github?.bootstrapAdmins ?? "",
        GITHUB_AUTHORIZE_URL: `${github.url}/login/oauth/authorize`,
        GITHUB_TOKEN_URL: `${github.url}/login/oauth/access_token`,
        GITHUB_API_BASE_URL: github.url,
      }
    : {};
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
    ...(opts.github?.block ? { github: opts.github.block } : {}),
  }, configEnv);
  const gateway = await startGateway(config, { host: "127.0.0.1", port: 0 });
  config.publicBaseUrl = gateway.url;
  return {
    dir,
    github,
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
      await Promise.all([
        mcpA.close(),
        mcpB.close(),
        helperA.close(),
        helperB.close(),
        github?.close(),
      ]);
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

export type GithubFlow = {
  start: Response;
  callback: Response;
  state: string;
  stateCookie: string;
};

/** Runs /oauth/github/start → fake GitHub approval → /oauth/github/callback. */
export async function githubLogin(
  env: TestEnv,
  user: FakeGithubUser,
  next = "/",
  opts: { tamperState?: boolean; dropCookie?: boolean } = {},
): Promise<GithubFlow> {
  if (!env.github) {
    throw new Error("githubLogin requires startTestEnv({ github: {} })");
  }
  const start = await fetch(`${env.url}/oauth/github/start?next=${encodeURIComponent(next)}`, {
    redirect: "manual",
  });
  if (start.status !== 302) {
    throw new Error(`github start failed ${start.status}`);
  }
  const location = new URL(start.headers.get("location") ?? "");
  const state = location.searchParams.get("state") ?? "";
  const stateCookie = cookieFrom(start, "agw_gh") ?? "";
  const code = env.github.authorize(
    user,
    location.searchParams.get("code_challenge") ?? "",
    location.searchParams.get("redirect_uri") ?? "",
  );
  const callback = await githubCallback(env, {
    code,
    state: opts.tamperState ? `${state}x` : state,
    cookie: opts.dropCookie ? "" : stateCookie,
  });
  return { start, callback, state, stateCookie };
}

export function githubCallback(
  env: TestEnv,
  input: { code: string; state: string; cookie: string },
): Promise<Response> {
  const q = new URLSearchParams({ code: input.code, state: input.state });
  return fetch(`${env.url}/oauth/github/callback?${q.toString()}`, {
    redirect: "manual",
    headers: input.cookie ? { cookie: input.cookie } : {},
  });
}

export function mcpInitialize(env: TestEnv, token: string): Promise<Response> {
  return fetch(`${env.url}/mcp`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      accept: "application/json, text/event-stream",
      "content-type": "application/json",
      "mcp-protocol-version": "2025-03-26",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "test", version: "1" },
      },
    }),
  });
}
