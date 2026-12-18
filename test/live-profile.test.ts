import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { USER_COOKIE } from "../src/http/cookies.js";
import { mergeProfile } from "../src/profiles/bot.js";
import {
  fetchLiveAccount,
  firstSpaceId,
  LiveAccountCache,
  parseMemberFields,
  unwrapMcpToolResult,
} from "../src/profiles/upstream.js";
import type { UserConfig } from "../src/types.js";
import {
  cookieFrom,
  login,
  PNG_1x1,
  pngOfSize,
  startTestEnv,
  type MockMcp,
  type TestEnv,
} from "./helpers.js";

function countToolCalls(mcp: MockMcp, name: string): number {
  return mcp.requests.filter((raw) => {
    if (!raw || typeof raw !== "object") {
      return false;
    }
    const msg = raw as { method?: string; params?: { name?: string } };
    return msg.method === "tools/call" && msg.params?.name === name;
  }).length;
}

describe("live Anytype account profile", { concurrency: false }, () => {
  it("parses member name/global_name/icon_image from MCP tool payloads", () => {
    const parsed = parseMemberFields({
      member: {
        name: "Nero",
        global_name: "nero.any",
        icon_image: "file-avatar-01",
      },
    });
    assert.equal(parsed.name, "Nero");
    assert.equal(parsed.iconImage, "file-avatar-01");
    assert.equal(parseMemberFields({ global_name: "only.any" }).name, "only.any");
    assert.equal(
      firstSpaceId({ data: [{ id: "space-1", name: "Home" }] }),
      "space-1",
    );
    assert.deepEqual(
      unwrapMcpToolResult({
        jsonrpc: "2.0",
        result: {
          content: [{ type: "text", text: JSON.stringify({ name: "Ada" }) }],
        },
      }),
      { name: "Ada" },
    );
  });

  it("honors local overrides over live Anytype values when merging", () => {
    const live = {
      ok: true,
      name: "Live Name",
      icon: { data: PNG_1x1, mime: "image/png" },
      fetchedAt: 10,
    };
    const fallback = mergeProfile(
      {
        userId: "a",
        name: "stored",
        nameCustom: false,
        iconRelativePath: null,
        iconMime: null,
        updatedAt: 0,
        anytypeSync: { attempted: false, synced: false, note: "" },
      },
      live,
      "fallback",
    );
    assert.equal(fallback.name, "Live Name");
    assert.equal(fallback.nameSource, "anytype");
    assert.equal(fallback.iconSource, "anytype");

    const custom = mergeProfile(
      {
        userId: "a",
        name: "Local Bot",
        nameCustom: true,
        iconRelativePath: "uploads/a-avatar.png",
        iconMime: "image/png",
        updatedAt: 99,
        anytypeSync: { attempted: false, synced: false, note: "" },
      },
      live,
      "fallback",
    );
    assert.equal(custom.name, "Local Bot");
    assert.equal(custom.nameSource, "custom");
    assert.equal(custom.iconSource, "upload");
  });

  it("caches live profile hits and misses with distinct TTLs", async () => {
    let now = 1_000;
    let calls = 0;
    const cache = new LiveAccountCache(async () => {
      calls += 1;
      if (calls === 1) {
        return { ok: false, name: null, icon: null, fetchedAt: now };
      }
      return { ok: true, name: "Cached", icon: null, fetchedAt: now };
    });
    cache.clock = () => now;
    const user = {
      passwordHash: "x",
      backend: { type: "http", url: "http://127.0.0.1/mcp" },
    } as UserConfig;

    await cache.get("u", user);
    await cache.get("u", user);
    assert.equal(calls, 1);

    now += 61_000;
    const second = await cache.get("u", user);
    assert.equal(calls, 2);
    assert.equal(second.name, "Cached");

    now += 10_000;
    await cache.get("u", user);
    assert.equal(calls, 2);

    now += 5 * 60 * 1000;
    await cache.get("u", user);
    assert.equal(calls, 3);
  });

  it("fails closed when the upstream MCP is unreachable", async () => {
    const account = await fetchLiveAccount(
      {
        passwordHash: "x",
        backend: { type: "http", url: "http://127.0.0.1:1/mcp" },
      },
      400,
    );
    assert.equal(account.ok, false);
    assert.equal(account.name, null);
    assert.equal(account.icon, null);
  });
});

describe("live profile HTTP integration", { concurrency: false }, () => {
  let env: TestEnv;
  const liveIcon = pngOfSize(80);

  before(async () => {
    env = await startTestEnv();
    env.mcpA.profile = {
      name: "Nero",
      global_name: "nero.any",
      iconBytes: liveIcon,
      iconMime: "image/png",
    };
  });

  after(async () => {
    await env?.close();
  });

  it("uses the live Anytype name and avatar when no local override is set", async () => {
    const a = await login(env, "alessandro");
    const get = await fetch(`${env.url}/api/bot-profile`, { headers: a.headers });
    assert.equal(get.status, 200);
    const profile = (await get.json()) as {
      name: string;
      name_source: string;
      icon_source: string;
      has_icon: boolean;
    };
    assert.equal(profile.name, "Nero");
    assert.equal(profile.name_source, "anytype");
    assert.equal(profile.icon_source, "anytype");
    assert.equal(profile.has_icon, false);

    const icon = await fetch(`${env.url}/api/bot-profile/icon`, { headers: a.headers });
    assert.equal(icon.status, 200);
    assert.equal(icon.headers.get("content-type"), "image/png");
    assert.ok(Buffer.from(await icon.arrayBuffer()).equals(liveIcon));
  });

  it("caches the upstream member lookup across page/API loads", async () => {
    const a = await login(env, "alessandro");
    const before = countToolCalls(env.mcpA, "API-get-member-me");
    await fetch(`${env.url}/api/bot-profile`, { headers: a.headers });
    await fetch(`${env.url}/api/bot-profile`, { headers: a.headers });
    await fetch(`${env.url}/api/bot-profile/icon`, { headers: a.headers });
    const after = countToolCalls(env.mcpA, "API-get-member-me");
    assert.equal(after, before);
  });

  it("keeps a saved local name and uploaded icon over the live account", async () => {
    const a = await login(env, "alessandro");
    const put = await fetch(`${env.url}/api/bot-profile`, {
      method: "PUT",
      headers: a.headers,
      body: JSON.stringify({ name: "Local Bot" }),
    });
    assert.equal(put.status, 200);
    const named = (await put.json()) as { name: string; name_source: string };
    assert.equal(named.name, "Local Bot");
    assert.equal(named.name_source, "custom");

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
    const uploaded = (await up.json()) as { has_icon: boolean; icon_source: string };
    assert.equal(uploaded.has_icon, true);
    assert.equal(uploaded.icon_source, "upload");

    const icon = await fetch(`${env.url}/api/bot-profile/icon`, { headers: a.headers });
    assert.ok(Buffer.from(await icon.arrayBuffer()).equals(PNG_1x1));
  });

  it("reset restores the live Anytype profile", async () => {
    const a = await login(env, "alessandro");
    const nameReset = await fetch(`${env.url}/api/bot-profile/reset-name`, {
      method: "POST",
      headers: a.headers,
    });
    assert.equal(nameReset.status, 200);
    const named = (await nameReset.json()) as { name: string; name_source: string };
    assert.equal(named.name, "Nero");
    assert.equal(named.name_source, "anytype");

    const iconReset = await fetch(`${env.url}/api/bot-profile/icon`, {
      method: "DELETE",
      headers: a.headers,
    });
    assert.equal(iconReset.status, 200);
    const cleared = (await iconReset.json()) as { has_icon: boolean; icon_source: string };
    assert.equal(cleared.has_icon, false);
    assert.equal(cleared.icon_source, "anytype");
  });

  it("reflects the live name in the dashboard and MCP initialize metadata", async () => {
    const loginRes = await fetch(`${env.url}/auth/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        username: "alessandro",
        password: env.passwords.alessandro,
      }),
    });
    const cookie = cookieFrom(loginRes, USER_COOKIE);
    assert.ok(cookie);
    const dash = await fetch(`${env.url}/`, { headers: { cookie } });
    const html = await dash.text();
    assert.match(html, /Nero/);
    assert.match(html, /Anytype account icon/);

    const a = await login(env, "alessandro");
    const init = await fetch(`${env.url}/mcp`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${a.access}`,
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
    assert.equal(init.status, 200);
    const body = (await init.json()) as { result?: { serverInfo?: { name?: string } } };
    assert.equal(body.result?.serverInfo?.name, "Nero");
  });

  it("falls back to the configured username when upstream profile fetch fails", async () => {
    env.mcpA.profile = { fail: true };
    env.gateway.profiles.live.clear("alessandro");
    const a = await login(env, "alessandro");
    const get = await fetch(`${env.url}/api/bot-profile`, { headers: a.headers });
    const profile = (await get.json()) as { name: string; name_source: string };
    assert.equal(profile.name, "Alessandro bot");
    assert.equal(profile.name_source, "default");
  });
});
