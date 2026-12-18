import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { after, before, describe, it } from "node:test";
import { login, startTestEnv, type TestEnv } from "./helpers.js";
import { PROTECTED_SPACE_MESSAGE } from "../src/mcp/space-guard.js";

async function mcpCall(
  env: TestEnv,
  token: string,
  body: unknown,
  extra: Record<string, string> = {},
) {
  return fetch(`${env.url}/mcp`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      accept: "application/json, text/event-stream",
      "content-type": "application/json",
      "mcp-protocol-version": "2025-03-26",
      ...extra,
    },
    body: JSON.stringify(body),
  });
}

describe("mcp routing", () => {
  let env: TestEnv;
  before(async () => {
    env = await startTestEnv();
  });
  after(async () => {
    await env?.close();
  });

  it("returns 401 with WWW-Authenticate when bearer is missing", async () => {
    const res = await fetch(`${env.url}/mcp`, {
      method: "POST",
      headers: { accept: "application/json", "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
    });
    assert.equal(res.status, 401);
    const www = res.headers.get("www-authenticate") ?? "";
    assert.match(www, /resource_metadata=/);
    assert.match(www, /Bearer realm="Anytype MCP"/);
  });

  it("returns 401 for invalid bearer", async () => {
    const res = await mcpCall(env, "totally-invalid", {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {},
    });
    assert.equal(res.status, 401);
  });

  it("routes initialize/tools/list/tools/call to isolated backends", async () => {
    const a = await login(env, "alessandro");
    const v = await login(env, "valentina");

    const initA = await mcpCall(env, a.access, {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "test", version: "1" },
      },
    });
    assert.equal(initA.status, 200);
    const sessionA = initA.headers.get("mcp-session-id");
    assert.ok(sessionA);
    const initBody = (await initA.json()) as { result?: { serverInfo?: { name?: string } } };
    assert.equal(initBody.result?.serverInfo?.name, "Alessandro bot");

    const initV = await mcpCall(env, v.access, {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "test", version: "1" },
      },
    });
    const sessionV = initV.headers.get("mcp-session-id");
    assert.ok(sessionV);
    assert.notEqual(sessionA, sessionV);

    const listA = await mcpCall(
      env,
      a.access,
      { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} },
      { "mcp-session-id": sessionA ?? "" },
    );
    const toolsA = (await listA.json()) as { result?: { tools?: Array<{ name: string }> } };
    assert.deepEqual(
      toolsA.result?.tools?.map((t) => t.name),
      ["whoami_alessandro", "API-join-space", "API-leave-space"],
    );

    const listV = await mcpCall(
      env,
      v.access,
      { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} },
      { "mcp-session-id": sessionV ?? "" },
    );
    const toolsV = (await listV.json()) as { result?: { tools?: Array<{ name: string }> } };
    assert.deepEqual(
      toolsV.result?.tools?.map((t) => t.name),
      ["whoami_valentina", "API-join-space", "API-leave-space"],
    );

    const callA = await mcpCall(
      env,
      a.access,
      {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "whoami_alessandro", arguments: { space_id: "space-a" } },
      },
      { "mcp-session-id": sessionA ?? "" },
    );
    const called = (await callA.json()) as { result?: { content?: Array<{ text: string }> } };
    assert.equal(called.result?.content?.[0]?.text, "alessandro");
  });

  it("rejects cross-user Mcp-Session-Id hijacking with 403", async () => {
    const a = await login(env, "alessandro");
    const v = await login(env, "valentina");
    const initA = await mcpCall(env, a.access, {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "t", version: "1" } },
    });
    const sessionA = initA.headers.get("mcp-session-id") ?? "";
    const hijack = await mcpCall(
      env,
      v.access,
      { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} },
      { "mcp-session-id": sessionA },
    );
    assert.equal(hijack.status, 403);
  });

  it("rejects invalid Origin", async () => {
    const a = await login(env, "alessandro");
    const res = await mcpCall(
      env,
      a.access,
      { jsonrpc: "2.0", id: 1, method: "initialize", params: {} },
      { origin: "https://evil.example" },
    );
    assert.equal(res.status, 403);
  });

  it("blocks tools/call that reference a protected space id", async () => {
    const a = await login(env, "alessandro");
    const session = await initSession(env, a.access);
    const before = env.mcpA.requests.length;
    const res = await mcpCall(
      env,
      a.access,
      {
        jsonrpc: "2.0",
        id: 41,
        method: "tools/call",
        params: {
          name: "API-get-object",
          arguments: { space_id: "alessandro-home" },
        },
      },
      { "mcp-session-id": session },
    );
    assert.equal(res.status, 200);
    const body = (await res.json()) as {
      jsonrpc: string;
      id: number;
      result: { isError?: boolean; content?: Array<{ text: string }> };
    };
    assert.equal(body.jsonrpc, "2.0");
    assert.equal(body.id, 41);
    assert.equal(body.result.isError, true);
    assert.match(body.result.content?.[0]?.text ?? "", /protected personal space/);
    assert.equal(env.mcpA.requests.length, before);

    const audit = await readFile(env.config.auditLogPath, "utf8");
    assert.match(audit, /"detail":"protected space"/);
  });

  it("blocks tools/call with a nested protected space id", async () => {
    const a = await login(env, "alessandro");
    const session = await initSession(env, a.access);
    const before = env.mcpA.requests.length;
    const res = await mcpCall(
      env,
      a.access,
      {
        jsonrpc: "2.0",
        id: 42,
        method: "tools/call",
        params: {
          name: "API-search-space",
          arguments: { filter: { nested: { spaceId: "alessandro-home" } } },
        },
      },
      { "mcp-session-id": session },
    );
    assert.equal(res.status, 200);
    const body = (await res.json()) as { id: number; result: { isError?: boolean } };
    assert.equal(body.id, 42);
    assert.equal(body.result.isError, true);
    assert.equal(env.mcpA.requests.length, before);
  });

  it("blocks only the protected entry in a JSON-RPC batch", async () => {
    const a = await login(env, "alessandro");
    const session = await initSession(env, a.access);
    const before = env.mcpA.requests.length;
    const res = await mcpCall(
      env,
      a.access,
      [
        {
          jsonrpc: "2.0",
          id: 51,
          method: "tools/call",
          params: {
            name: "whoami_alessandro",
            arguments: { space_id: "alessandro-work" },
          },
        },
        {
          jsonrpc: "2.0",
          id: 52,
          method: "tools/call",
          params: {
            name: "API-get-object",
            arguments: { space_id: "alessandro-home" },
          },
        },
      ],
      { "mcp-session-id": session },
    );
    assert.equal(res.status, 200);
    const body = (await res.json()) as Array<{
      id: number;
      result: { isError?: boolean; content?: Array<{ text: string }> };
    }>;
    assert.equal(Array.isArray(body), true);
    assert.equal(body.length, 2);
    const allowed = body.find((item) => item.id === 51);
    const blocked = body.find((item) => item.id === 52);
    assert.equal(allowed?.result?.content?.[0]?.text, "alessandro");
    assert.equal(blocked?.result?.isError, true);
    assert.equal(blocked?.result?.content?.[0]?.text, PROTECTED_SPACE_MESSAGE);
    const forwarded = env.mcpA.requests.slice(before);
    assert.equal(forwarded.length, 1);
    const sent = forwarded[0] as Array<{ id: number }>;
    assert.equal(Array.isArray(sent), true);
    assert.equal(sent.length, 1);
    assert.equal(sent[0]?.id, 51);
  });

  it("allows tools/call for non-protected spaces", async () => {
    const a = await login(env, "alessandro");
    const session = await initSession(env, a.access);
    const res = await mcpCall(
      env,
      a.access,
      {
        jsonrpc: "2.0",
        id: 43,
        method: "tools/call",
        params: {
          name: "whoami_alessandro",
          arguments: { space_id: "alessandro-work" },
        },
      },
      { "mcp-session-id": session },
    );
    const body = (await res.json()) as { result?: { isError?: boolean; content?: Array<{ text: string }> } };
    assert.equal(res.status, 200);
    assert.equal(body.result?.isError, undefined);
    assert.equal(body.result?.content?.[0]?.text, "alessandro");
  });

  it("filters protected spaces out of API-list-spaces JSON responses", async () => {
    const a = await login(env, "alessandro");
    const session = await initSession(env, a.access);
    const res = await mcpCall(
      env,
      a.access,
      {
        jsonrpc: "2.0",
        id: 61,
        method: "tools/call",
        params: { name: "API-list-spaces", arguments: { limit: 25 } },
      },
      { "mcp-session-id": session },
    );
    assert.equal(res.status, 200);
    const body = (await res.json()) as {
      result: {
        content: Array<{ text: string }>;
        structuredContent: {
          data: Array<{ id: string }>;
          spaces: Array<{ id: string }>;
          pagination: { total: number };
        };
      };
    };
    const ids = body.result.structuredContent.data.map((s) => s.id);
    assert.deepEqual(ids, ["alessandro-work"]);
    assert.deepEqual(
      body.result.structuredContent.spaces.map((s) => s.id),
      ["alessandro-work"],
    );
    assert.equal(body.result.structuredContent.pagination.total, 1);
    const nested = JSON.parse(body.result.content[0]?.text ?? "{}") as {
      data: Array<{ id: string }>;
      pagination: { total: number };
    };
    assert.deepEqual(
      nested.data.map((s) => s.id),
      ["alessandro-work"],
    );
    assert.equal(nested.pagination.total, 1);
    assert.equal(JSON.stringify(body).includes("alessandro-home"), false);
  });

  it("filters protected spaces out of text/event-stream MCP responses", async () => {
    const a = await login(env, "alessandro");
    const session = await initSession(env, a.access);
    const res = await mcpCall(
      env,
      a.access,
      {
        jsonrpc: "2.0",
        id: 62,
        method: "tools/call",
        params: { name: "API-list-spaces", arguments: {} },
      },
      {
        "mcp-session-id": session,
        accept: "text/event-stream",
      },
    );
    assert.equal(res.status, 200);
    assert.match(res.headers.get("content-type") ?? "", /text\/event-stream/);
    const text = await res.text();
    assert.match(text, /event: message/);
    assert.match(text, /data: /);
    const dataLine = text
      .split(/\r?\n/)
      .find((line) => line.startsWith("data: ") && line.length > 6);
    assert.ok(dataLine);
    const payload = JSON.parse(dataLine.slice(6)) as {
      result: { structuredContent: { data: Array<{ id: string }>; pagination: { total: number } } };
    };
    assert.deepEqual(
      payload.result.structuredContent.data.map((s) => s.id),
      ["alessandro-work"],
    );
    assert.equal(payload.result.structuredContent.pagination.total, 1);
    assert.equal(text.includes("alessandro-home"), false);
  });

  it("passes MCP traffic through unchanged when protectedSpaceIds is unset", async () => {
    const v = await login(env, "valentina");
    const session = await initSession(env, v.access);
    const listed = await mcpCall(
      env,
      v.access,
      {
        jsonrpc: "2.0",
        id: 71,
        method: "tools/call",
        params: { name: "API-list-spaces", arguments: {} },
      },
      { "mcp-session-id": session },
    );
    const body = (await listed.json()) as {
      result: { structuredContent: { data: Array<{ id: string }>; pagination: { total: number } } };
    };
    assert.deepEqual(
      body.result.structuredContent.data.map((s) => s.id),
      ["valentina-home", "valentina-work"],
    );
    assert.equal(body.result.structuredContent.pagination.total, 2);

    const call = await mcpCall(
      env,
      v.access,
      {
        jsonrpc: "2.0",
        id: 72,
        method: "tools/call",
        params: {
          name: "whoami_valentina",
          arguments: { space_id: "valentina-home" },
        },
      },
      { "mcp-session-id": session },
    );
    const called = (await call.json()) as { result?: { isError?: boolean; content?: Array<{ text: string }> } };
    assert.equal(called.result?.isError, undefined);
    assert.equal(called.result?.content?.[0]?.text, "valentina");
  });

  it("injects API-join-space and API-leave-space into tools/list JSON when spaceControl is set", async () => {
    const a = await login(env, "alessandro");
    const session = await initSession(env, a.access);
    const res = await mcpCall(
      env,
      a.access,
      { jsonrpc: "2.0", id: 81, method: "tools/list", params: {} },
      { "mcp-session-id": session },
    );
    assert.equal(res.status, 200);
    const body = (await res.json()) as {
      result?: { tools?: Array<{ name: string; inputSchema?: { required?: string[] } }> };
    };
    const names = body.result?.tools?.map((t) => t.name) ?? [];
    assert.ok(names.includes("API-join-space"));
    assert.ok(names.includes("API-leave-space"));
    const join = body.result?.tools?.find((t) => t.name === "API-join-space");
    const leave = body.result?.tools?.find((t) => t.name === "API-leave-space");
    assert.deepEqual(join?.inputSchema?.required, ["invite_url"]);
    assert.deepEqual(leave?.inputSchema?.required, ["space_id"]);
  });

  it("injects gateway space tools into tools/list SSE responses", async () => {
    const a = await login(env, "alessandro");
    const session = await initSession(env, a.access);
    const res = await mcpCall(
      env,
      a.access,
      { jsonrpc: "2.0", id: 82, method: "tools/list", params: {} },
      { "mcp-session-id": session, accept: "text/event-stream" },
    );
    assert.equal(res.status, 200);
    assert.match(res.headers.get("content-type") ?? "", /text\/event-stream/);
    const text = await res.text();
    const dataLine = text
      .split(/\r?\n/)
      .find((line) => line.startsWith("data: ") && line.length > 6);
    assert.ok(dataLine);
    const payload = JSON.parse(dataLine.slice(6)) as {
      result?: { tools?: Array<{ name: string }> };
    };
    const names = payload.result?.tools?.map((t) => t.name) ?? [];
    assert.ok(names.includes("API-join-space"));
    assert.ok(names.includes("API-leave-space"));
  });

  it("does not advertise gateway space tools when spaceControl is unset", async () => {
    const g = await login(env, "guest");
    const session = await initSession(env, g.access);
    const res = await mcpCall(
      env,
      g.access,
      { jsonrpc: "2.0", id: 83, method: "tools/list", params: {} },
      { "mcp-session-id": session },
    );
    const body = (await res.json()) as { result?: { tools?: Array<{ name: string }> } };
    const names = body.result?.tools?.map((t) => t.name) ?? [];
    assert.equal(names.includes("API-join-space"), false);
    assert.equal(names.includes("API-leave-space"), false);
  });

  it("joins a space via API-join-space without forwarding to upstream MCP", async () => {
    const a = await login(env, "alessandro");
    const session = await initSession(env, a.access);
    const before = env.mcpA.requests.length;
    const invite = "https://invite.example.com/bafyreiabcdefgxyz#secretKeyValue99";
    const res = await mcpCall(
      env,
      a.access,
      {
        jsonrpc: "2.0",
        id: 84,
        method: "tools/call",
        params: { name: "API-join-space", arguments: { invite_url: invite } },
      },
      { "mcp-session-id": session },
    );
    assert.equal(res.status, 200);
    const parsed = parseToolJson(await res.json());
    assert.equal(parsed.isError, false);
    assert.equal(parsed.data.status, "joined");
    assert.equal(parsed.data.space_id, "alessandro-joined");
    assert.ok(env.helperA.lastJoin?.startsWith("https://invite.example.com/"));
    assert.equal(env.mcpA.requests.length, before);

    const alias = await mcpCall(
      env,
      a.access,
      {
        jsonrpc: "2.0",
        id: 85,
        method: "tools/call",
        params: {
          name: "API-join-space",
          arguments: { inviteUrl: "https://invite.example.com/bafyreisecondinvite#secretKeyValue99" },
        },
      },
      { "mcp-session-id": session },
    );
    const aliased = parseToolJson(await alias.json());
    assert.equal(aliased.isError, false);
    assert.equal(aliased.data.status, "joined");
  });

  it("returns isError from API-join-space on invalid invites and when unconfigured", async () => {
    const a = await login(env, "alessandro");
    const session = await initSession(env, a.access);
    const bad = await mcpCall(
      env,
      a.access,
      {
        jsonrpc: "2.0",
        id: 86,
        method: "tools/call",
        params: { name: "API-join-space", arguments: { invite_url: "not-a-link" } },
      },
      { "mcp-session-id": session },
    );
    const badBody = parseToolJson(await bad.json());
    assert.equal(badBody.isError, true);
    assert.equal(badBody.data.error, "invalid_invite");

    const g = await login(env, "guest");
    const guestSession = await initSession(env, g.access);
    const unconfigured = await mcpCall(
      env,
      g.access,
      {
        jsonrpc: "2.0",
        id: 87,
        method: "tools/call",
        params: {
          name: "API-join-space",
          arguments: { invite_url: "https://invite.example.com/bafyreiabcdefgxyz#secretKeyValue99" },
        },
      },
      { "mcp-session-id": guestSession },
    );
    const unconf = parseToolJson(await unconfigured.json());
    assert.equal(unconf.isError, true);
    assert.equal(unconf.data.error, "space_control_unconfigured");
  });

  it("leaves a space via API-leave-space and refuses protected personal spaces", async () => {
    const a = await login(env, "alessandro");
    const session = await initSession(env, a.access);
    const before = env.mcpA.requests.length;

    const leave = await mcpCall(
      env,
      a.access,
      {
        jsonrpc: "2.0",
        id: 88,
        method: "tools/call",
        params: { name: "API-leave-space", arguments: { spaceId: "alessandro-unnamed" } },
      },
      { "mcp-session-id": session },
    );
    const left = parseToolJson(await leave.json());
    assert.equal(left.isError, false);
    assert.equal(left.data.ok, true);
    assert.equal(left.data.space_id, "alessandro-unnamed");
    assert.equal(env.helperA.spaces.has("alessandro-unnamed"), false);
    assert.equal(env.mcpA.requests.length, before);

    const blocked = await mcpCall(
      env,
      a.access,
      {
        jsonrpc: "2.0",
        id: 89,
        method: "tools/call",
        params: { name: "API-leave-space", arguments: { space_id: "alessandro-home" } },
      },
      { "mcp-session-id": session },
    );
    const refused = parseToolJson(await blocked.json());
    assert.equal(refused.isError, true);
    assert.equal(refused.data.error, "protected_space");
    assert.match(String(refused.data.error_description), /Personal space cannot be left/);
    assert.equal(env.helperA.spaces.has("alessandro-home"), true);
    assert.equal(env.mcpA.requests.length, before);

    const audit = await readFile(env.config.auditLogPath, "utf8");
    assert.match(audit, /"type":"spaces.join"/);
    assert.match(audit, /"type":"spaces.leave"/);
    assert.match(audit, /"detail":"protected space"/);
  });
});

function parseToolJson(body: unknown): {
  isError: boolean;
  data: Record<string, unknown>;
} {
  const typed = body as {
    result?: { isError?: boolean; content?: Array<{ text: string }> };
  };
  const text = typed.result?.content?.[0]?.text ?? "{}";
  let data: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(text);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      data = parsed as Record<string, unknown>;
    }
  } catch {
    data = { text };
  }
  return { isError: typed.result?.isError === true, data };
}

async function initSession(env: TestEnv, token: string): Promise<string> {
  const init = await mcpCall(env, token, {
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: {
      protocolVersion: "2025-03-26",
      capabilities: {},
      clientInfo: { name: "test", version: "1" },
    },
  });
  assert.equal(init.status, 200);
  const session = init.headers.get("mcp-session-id");
  assert.ok(session);
  return session;
}
