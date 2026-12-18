import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { after, before, describe, it } from "node:test";
import { login, startTestEnv, type TestEnv } from "./helpers.js";

describe("discovery, health, audit", () => {
  let env: TestEnv;
  before(async () => {
    env = await startTestEnv();
  });
  after(async () => {
    await env?.close();
  });

  it("serves health without leaking config", async () => {
    const res = await fetch(`${env.url}/health`);
    assert.equal(res.status, 200);
    const body = (await res.json()) as Record<string, unknown>;
    assert.deepEqual(body, { status: "ok" });
    assert.equal(JSON.stringify(body).includes("alessandro"), false);
  });

  it("serves OAuth protected resource and authorization server metadata", async () => {
    const prm = await fetch(`${env.url}/.well-known/oauth-protected-resource`);
    assert.equal(prm.status, 200);
    const prmBody = (await prm.json()) as Record<string, unknown>;
    assert.equal(typeof prmBody["resource"], "string");
    assert.equal(prmBody["resource_name"], "Anytype MCP");
    assert.ok(Array.isArray(prmBody["authorization_servers"]));
    assert.deepEqual(prmBody["bearer_methods_supported"], ["header"]);

    const as = await fetch(`${env.url}/.well-known/oauth-authorization-server`);
    assert.equal(as.status, 200);
    const asBody = (await as.json()) as Record<string, unknown>;
    assert.ok(String(asBody["authorization_endpoint"]).endsWith("/authorize"));
    assert.ok(String(asBody["token_endpoint"]).endsWith("/token"));
    assert.deepEqual(asBody["code_challenge_methods_supported"], ["S256"]);
    assert.ok((asBody["grant_types_supported"] as string[]).includes("authorization_code"));
    assert.ok((asBody["grant_types_supported"] as string[]).includes("refresh_token"));
  });

  it("audits tool calls without secrets", async () => {
    const a = await login(env, "alessandro");
    const init = await fetch(`${env.url}/mcp`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${a.access}`,
        accept: "application/json",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "t", version: "1" } },
      }),
    });
    const session = init.headers.get("mcp-session-id") ?? "";
    await fetch(`${env.url}/mcp`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${a.access}`,
        accept: "application/json",
        "content-type": "application/json",
        "mcp-session-id": session,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "whoami_alessandro", arguments: { space_id: "space-a" } },
      }),
    });
    const jsonl = await readFile(env.config.auditLogPath, "utf8");
    assert.match(jsonl, /"user":"alessandro"/);
    assert.match(jsonl, /whoami_alessandro/);
    assert.match(jsonl, /tools\/call/);
    assert.doesNotMatch(jsonl, /alessandro-pass/);
    assert.doesNotMatch(jsonl, new RegExp(a.access));
    assert.doesNotMatch(jsonl, new RegExp(a.refresh));
  });
});
