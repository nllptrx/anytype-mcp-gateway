import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { ADMIN_COOKIE } from "../src/http/cookies.js";
import { cookieFrom, login, startTestEnv, type TestEnv } from "./helpers.js";

describe("admin", () => {
  let env: TestEnv;
  before(async () => {
    env = await startTestEnv();
  });
  after(async () => {
    await env?.close();
  });

  it("rejects unauthenticated /admin with redirect", async () => {
    const res = await fetch(`${env.url}/admin`, { redirect: "manual" });
    assert.equal(res.status, 302);
    assert.equal(res.headers.get("location"), "/admin/login");
  });

  it("rejects unauthenticated /admin/api/events with 401", async () => {
    const res = await fetch(`${env.url}/admin/api/events`);
    assert.equal(res.status, 401);
  });

  it("rejects regular user credentials on admin login", async () => {
    const res = await fetch(`${env.url}/admin/login`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({
        username: "alessandro",
        password: env.passwords.alessandro,
      }),
    });
    assert.equal(res.status, 401);
  });

  it("accepts admin login and filters events by user and date", async () => {
    await login(env, "alessandro");
    await login(env, "valentina");

    const loginRes = await fetch(`${env.url}/admin/login`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({
        username: "admin",
        password: env.passwords.admin,
      }),
    });
    assert.equal(loginRes.status, 200);
    const cookie = cookieFrom(loginRes, ADMIN_COOKIE);
    assert.ok(cookie);

    const all = await fetch(`${env.url}/admin/api/events`, {
      headers: { cookie: cookie ?? "" },
    });
    assert.equal(all.status, 200);
    const allBody = (await all.json()) as { events: Array<{ userId: string; type: string; ts: number }> };
    assert.ok(allBody.events.some((e) => e.userId === "alessandro" && e.type === "auth.login"));
    assert.ok(allBody.events.some((e) => e.userId === "valentina"));

    const filtered = await fetch(`${env.url}/admin/api/events?user=alessandro`, {
      headers: { cookie: cookie ?? "" },
    });
    const filteredBody = (await filtered.json()) as { events: Array<{ userId: string }> };
    assert.ok(filteredBody.events.length > 0);
    assert.ok(filteredBody.events.every((e) => e.userId === "alessandro"));

    const from = new Date(Date.now() + 60_000).toISOString();
    const future = await fetch(
      `${env.url}/admin/api/events?from=${encodeURIComponent(from)}`,
      { headers: { cookie: cookie ?? "" } },
    );
    const futureBody = (await future.json()) as { events: unknown[] };
    assert.equal(futureBody.events.length, 0);

    const to = new Date(Date.now() - 60_000).toISOString();
    const past = await fetch(
      `${env.url}/admin/api/events?to=${encodeURIComponent(to)}`,
      { headers: { cookie: cookie ?? "" } },
    );
    const pastBody = (await past.json()) as { events: unknown[] };
    assert.equal(pastBody.events.length, 0);
  });
});
