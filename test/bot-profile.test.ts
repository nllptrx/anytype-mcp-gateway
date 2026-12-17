import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { login, PNG_1x1, startTestEnv, type TestEnv } from "./helpers.js";

describe("bot profile", () => {
  let env: TestEnv;
  before(async () => {
    env = await startTestEnv();
  });
  after(async () => {
    await env?.close();
  });

  it("updates and persists bot name per user", async () => {
    const a = await login(env, "alessandro");
    const v = await login(env, "valentina");

    const put = await fetch(`${env.url}/api/bot-profile`, {
      method: "PUT",
      headers: a.headers,
      body: JSON.stringify({ name: "Nero Gateway" }),
    });
    assert.equal(put.status, 200);
    const saved = (await put.json()) as { name: string };
    assert.equal(saved.name, "Nero Gateway");

    const getA = await fetch(`${env.url}/api/bot-profile`, { headers: a.headers });
    const profileA = (await getA.json()) as { name: string };
    assert.equal(profileA.name, "Nero Gateway");

    const getV = await fetch(`${env.url}/api/bot-profile`, { headers: v.headers });
    const profileV = (await getV.json()) as { name: string };
    assert.equal(profileV.name, "Valentina bot");
    assert.notEqual(profileV.name, profileA.name);
  });

  it("stores icons per user without leaking across tenants", async () => {
    const a = await login(env, "alessandro");
    const v = await login(env, "valentina");

    const up = await fetch(`${env.url}/api/bot-profile/icon`, {
      method: "POST",
      headers: {
        authorization: a.headers.authorization ?? "",
        "content-type": "image/png",
        accept: "application/json",
      },
      body: PNG_1x1,
    });
    assert.equal(up.status, 200);
    const body = (await up.json()) as { has_icon: boolean };
    assert.equal(body.has_icon, true);

    const iconA = await fetch(`${env.url}/api/bot-profile/icon`, { headers: a.headers });
    assert.equal(iconA.status, 200);
    assert.equal(iconA.headers.get("content-type"), "image/png");
    const bytes = Buffer.from(await iconA.arrayBuffer());
    assert.ok(bytes.equals(PNG_1x1));

    const iconV = await fetch(`${env.url}/api/bot-profile/icon`, { headers: v.headers });
    assert.equal(iconV.status, 404);
  });

  it("rejects non-image uploads", async () => {
    const a = await login(env, "alessandro");
    const res = await fetch(`${env.url}/api/bot-profile/icon`, {
      method: "POST",
      headers: {
        authorization: a.headers.authorization ?? "",
        "content-type": "text/plain",
        accept: "application/json",
      },
      body: "not-an-image",
    });
    assert.equal(res.status, 400);
  });
});
