import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { login, startTestEnv, type TestEnv } from "./helpers.js";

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
      ["whoami_alessandro"],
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
      ["whoami_valentina"],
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
});
