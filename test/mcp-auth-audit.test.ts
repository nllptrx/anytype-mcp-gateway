import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { login, startTestEnv, type TestEnv } from "./helpers.js";

type AuditLine = {
  type: string;
  action_class: string;
  status: string;
  mcp_method: string | null;
  detail: string | null;
};

describe("/mcp 401 audit logging", { concurrency: false }, () => {
  let env: TestEnv;

  before(async () => {
    env = await startTestEnv();
  });

  after(async () => {
    await env?.close();
  });

  async function auditLines(): Promise<{ lines: AuditLine[]; raw: string }> {
    const raw = await readFile(join(env.dir, "audit.jsonl"), "utf8").catch(() => "");
    const lines = raw
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l) as AuditLine);
    return { lines, raw };
  }

  async function failures(): Promise<AuditLine[]> {
    return (await auditLines()).lines.filter((l) => l.type === "mcp.auth_failed");
  }

  it("logs a missing bearer token", async () => {
    const before = (await failures()).length;
    const res = await fetch(env.url + "/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", "user-agent": "probe-agent/1.0" },
      body: "{}",
    });
    assert.equal(res.status, 401);
    const all = await failures();
    assert.equal(all.length, before + 1);
    const entry = all.at(-1)!;
    assert.equal(entry.action_class, "auth");
    assert.equal(entry.status, "401");
    const detail = JSON.parse(entry.detail ?? "{}") as Record<string, unknown>;
    assert.equal(detail["reason"], "missing_token");
    assert.equal(detail["http_method"], "POST");
    assert.equal(detail["auth_header_present"], false);
    assert.equal(detail["auth_scheme"], "none");
    assert.equal(detail["user_agent"], "probe-agent/1.0");
    assert.equal(detail["mcp_session_id_present"], false);
  });

  it("logs an invalid bearer token without recording the token", async () => {
    const bad = "invalid-bearer-value-0123456789abcdef";
    const res = await fetch(env.url + "/mcp", {
      method: "POST",
      headers: {
        authorization: "Bearer " + bad,
        "content-type": "application/json",
        "mcp-session-id": "sess-123",
      },
      body: "{}",
    });
    assert.equal(res.status, 401);
    const entry = (await failures()).at(-1)!;
    const detail = JSON.parse(entry.detail ?? "{}") as Record<string, unknown>;
    assert.equal(detail["reason"], "invalid_token");
    assert.equal(detail["auth_header_present"], true);
    assert.equal(detail["auth_scheme"], "Bearer");
    assert.equal(detail["mcp_session_id_present"], true);
    const { raw } = await auditLines();
    assert.ok(!raw.includes(bad));
    assert.ok(!raw.includes(bad.slice(0, 12)));
  });

  it("logs a non-Bearer authorization scheme without recording its value", async () => {
    const secret = "basic-credential-abcdef";
    const res = await fetch(env.url + "/mcp", {
      method: "GET",
      headers: { authorization: "Basic " + secret },
    });
    assert.equal(res.status, 401);
    const entry = (await failures()).at(-1)!;
    const detail = JSON.parse(entry.detail ?? "{}") as Record<string, unknown>;
    assert.equal(detail["reason"], "invalid_scheme");
    assert.equal(detail["auth_scheme"], "other");
    assert.equal(detail["http_method"], "GET");
    const { raw } = await auditLines();
    assert.ok(!raw.includes(secret));
  });

  it("logs an expired bearer token as expired_token", async () => {
    const a = await login(env, "alessandro");
    const expired = "expired-token-value-0123456789";
    env.gateway.store.putAccessToken({
      token: expired,
      sessionId: a.sessionId,
      userId: "alessandro",
      expiresAt: Date.now() - 1000,
    });
    const res = await fetch(env.url + "/mcp", {
      method: "POST",
      headers: { authorization: "Bearer " + expired, "content-type": "application/json" },
      body: "{}",
    });
    assert.equal(res.status, 401);
    const entry = (await failures()).at(-1)!;
    const detail = JSON.parse(entry.detail ?? "{}") as Record<string, unknown>;
    assert.equal(detail["reason"], "expired_token");
    const { raw } = await auditLines();
    assert.ok(!raw.includes(expired));
    assert.ok(!raw.includes(a.access));
  });

  it("does not log auth failures for valid tokens", async () => {
    const a = await login(env, "alessandro");
    const before = (await failures()).length;
    const res = await fetch(env.url + "/mcp", {
      method: "POST",
      headers: {
        authorization: "Bearer " + a.access,
        accept: "application/json, text/event-stream",
        "content-type": "application/json",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
    });
    assert.notEqual(res.status, 401);
    assert.equal((await failures()).length, before);
  });
});
