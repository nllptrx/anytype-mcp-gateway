import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { USER_COOKIE } from "../src/http/cookies.js";
import { cookieFrom, login, startTestEnv, type TestEnv } from "./helpers.js";

describe("auth", () => {
  let env: TestEnv;
  before(async () => {
    env = await startTestEnv();
  });
  after(async () => {
    await env?.close();
  });

  it("issues access and refresh tokens on JSON login", async () => {
    const res = await fetch(`${env.url}/auth/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        username: "alessandro",
        password: env.passwords.alessandro,
      }),
    });
    assert.equal(res.status, 200);
    const body = (await res.json()) as Record<string, unknown>;
    assert.equal(body["token_type"], "Bearer");
    assert.equal(typeof body["access_token"], "string");
    assert.equal(typeof body["refresh_token"], "string");
    assert.equal(typeof body["session_id"], "string");
    assert.equal(body["expires_in"], 3600);
    assert.ok(cookieFrom(res, USER_COOKIE));
  });

  it("rejects invalid passwords", async () => {
    const res = await fetch(`${env.url}/auth/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "alessandro", password: "nope" }),
    });
    assert.equal(res.status, 401);
  });

  it("rotates refresh tokens and rejects reuse", async () => {
    const first = await login(env, "alessandro");
    const refresh1 = await fetch(`${env.url}/auth/refresh`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ refresh_token: first.refresh }),
    });
    assert.equal(refresh1.status, 200);
    const rotated = (await refresh1.json()) as {
      access_token: string;
      refresh_token: string;
    };
    assert.notEqual(rotated.access_token, first.access);
    assert.notEqual(rotated.refresh_token, first.refresh);

    const reuse = await fetch(`${env.url}/auth/refresh`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ refresh_token: first.refresh }),
    });
    assert.equal(reuse.status, 401);
    const reuseBody = (await reuse.json()) as { error_description?: string };
    assert.match(String(reuseBody.error_description), /reuse/i);

    const refresh2 = await fetch(`${env.url}/auth/refresh`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ refresh_token: rotated.refresh_token }),
    });
    assert.equal(refresh2.status, 401);
  });

  it("lists and revokes sessions", async () => {
    const session = await login(env, "valentina");
    const listed = await fetch(`${env.url}/auth/sessions`, {
      headers: session.headers,
    });
    assert.equal(listed.status, 200);
    const rows = (await listed.json()) as Array<{ id: string }>;
    assert.ok(rows.some((r) => r.id === session.sessionId));

    const revoked = await fetch(`${env.url}/auth/sessions/${session.sessionId}`, {
      method: "DELETE",
      headers: session.headers,
    });
    assert.equal(revoked.status, 200);

    const after = await fetch(`${env.url}/auth/sessions`, {
      headers: session.headers,
    });
    assert.equal(after.status, 401);
  });

  it("logs out the current session", async () => {
    const session = await login(env, "alessandro");
    const res = await fetch(`${env.url}/auth/logout`, {
      method: "POST",
      headers: { ...session.headers, accept: "application/json" },
    });
    assert.equal(res.status, 200);
    const ping = await fetch(`${env.url}/auth/sessions`, {
      headers: session.headers,
    });
    assert.equal(ping.status, 401);
  });

  it("accepts static API tokens", async () => {
    const res = await fetch(`${env.url}/auth/sessions`, {
      headers: { authorization: `Bearer ${env.apiToken}` },
    });
    assert.equal(res.status, 200);
  });

  it("rejects expired access tokens with WWW-Authenticate", async () => {
    const session = await login(env, "alessandro");
    env.gateway.store.putAccessToken({
      token: "expired-token-value-xxxxxxxxxxxxxxxxxxxx",
      sessionId: session.sessionId,
      userId: "alessandro",
      expiresAt: Date.now() - 1000,
    });
    const res = await fetch(`${env.url}/mcp`, {
      method: "POST",
      headers: {
        authorization: "Bearer expired-token-value-xxxxxxxxxxxxxxxxxxxx",
        accept: "application/json",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {},
      }),
    });
    assert.equal(res.status, 401);
    const www = res.headers.get("www-authenticate") ?? "";
    assert.match(www, /Bearer/i);
    assert.match(www, /resource_metadata=/);
  });
});
