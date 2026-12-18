import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { DEFAULT_MAX_UPLOAD_BYTES } from "../src/config.js";
import { USER_COOKIE } from "../src/http/cookies.js";
import { DEFAULT_BOT_ICON_MIME, DEFAULT_BOT_ICON_PATH } from "../src/profiles/bot.js";
import { APP_CSS_HREF } from "../src/ui/html.js";
import {
  cookieFrom,
  login,
  PNG_1x1,
  pngOfSize,
  startTestEnv,
  type TestEnv,
} from "./helpers.js";

function assertPlaceholderIcon(res: Response, body: string): void {
  assert.equal(res.status, 200);
  const type = res.headers.get("content-type") ?? "";
  assert.match(type, /^image\/svg\+xml/);
  assert.ok(body.length > 0);
  assert.match(body, /<svg[\s>]/i);
}

describe("bot profile", { concurrency: false }, () => {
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
    assertPlaceholderIcon(iconV, await iconV.text());
  });

  it("serves the default placeholder bot icon when none is uploaded", async () => {
    const v = await login(env, "valentina");
    const res = await fetch(`${env.url}/api/bot-profile/icon`, { headers: v.headers });
    const body = await res.text();
    assertPlaceholderIcon(res, body);
    assert.equal(res.headers.get("content-type"), DEFAULT_BOT_ICON_MIME);

    const asset = await fetch(`${env.url}${DEFAULT_BOT_ICON_PATH}`);
    assertPlaceholderIcon(asset, await asset.text());
  });

  it("falls back to the placeholder after the custom icon is reset", async () => {
    const a = await login(env, "alessandro");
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

    const cleared = await fetch(`${env.url}/api/bot-profile/icon`, {
      method: "DELETE",
      headers: a.headers,
    });
    assert.equal(cleared.status, 200);
    const clearedBody = (await cleared.json()) as { has_icon: boolean; icon_url: string };
    assert.equal(clearedBody.has_icon, false);
    assert.equal(clearedBody.icon_url, "/api/bot-profile/icon");

    const icon = await fetch(`${env.url}/api/bot-profile/icon`, { headers: a.headers });
    assertPlaceholderIcon(icon, await icon.text());
  });

  it("renders header and profile preview avatars with a placeholder fallback", async () => {
    const loginRes = await fetch(`${env.url}/auth/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        username: "valentina",
        password: env.passwords.valentina,
      }),
    });
    assert.equal(loginRes.status, 200);
    const cookie = cookieFrom(loginRes, USER_COOKIE);
    assert.ok(cookie);

    const dash = await fetch(`${env.url}/`, { headers: { cookie } });
    assert.equal(dash.status, 200);
    const html = await dash.text();
    assert.match(html, /class="avatar"/);
    assert.match(html, /class="avatar avatar-lg"/);
    assert.match(html, /\/api\/bot-profile\/icon/);
    assert.ok(html.includes(`onerror="this.onerror=null;this.src='${DEFAULT_BOT_ICON_PATH}'"`));
    assert.ok(html.includes('src="/api/bot-profile/icon'));
    assert.ok(html.includes(`href="${APP_CSS_HREF}"`));
    assert.match(html, /\/assets\/app\.css\?v=[0-9a-f]{12}/);
  });

  it("versions the stylesheet on public HTML pages", async () => {
    const res = await fetch(`${env.url}/login`);
    assert.equal(res.status, 200);
    const html = await res.text();
    assert.match(html, /href="\/assets\/app\.css\?v=[0-9a-f]{12}"/);
    assert.ok(html.includes(APP_CSS_HREF));
    const css = await fetch(`${env.url}${APP_CSS_HREF}`);
    assert.equal(css.status, 200);
    assert.match(css.headers.get("content-type") ?? "", /text\/css/);
  });

  it("accepts a valid icon larger than 512 KB and under 5 MiB", async () => {
    assert.equal(env.config.maxUploadBytes, DEFAULT_MAX_UPLOAD_BYTES);
    const a = await login(env, "alessandro");
    const data = pngOfSize(600_000);
    const up = await fetch(`${env.url}/api/bot-profile/icon`, {
      method: "POST",
      headers: {
        authorization: a.headers.authorization ?? "",
        "content-type": "image/png",
        accept: "application/json",
      },
      body: data,
    });
    assert.equal(up.status, 200);
    const saved = (await up.json()) as { has_icon: boolean };
    assert.equal(saved.has_icon, true);

    const icon = await fetch(`${env.url}/api/bot-profile/icon`, { headers: a.headers });
    assert.equal(icon.status, 200);
    assert.equal(icon.headers.get("content-type"), "image/png");
    const bytes = Buffer.from(await icon.arrayBuffer());
    assert.equal(bytes.length, data.length);
    assert.ok(bytes.subarray(0, PNG_1x1.length).equals(PNG_1x1));
  });

  it("returns HTTP 413 without resetting the socket when the icon exceeds maxUploadBytes", async () => {
    const a = await login(env, "alessandro");
    const form = new FormData();
    form.append(
      "icon",
      new Blob([Buffer.alloc(env.config.maxUploadBytes + 1)], { type: "image/png" }),
      "big.png",
    );
    const res = await fetch(`${env.url}/api/bot-profile/icon`, {
      method: "POST",
      headers: {
        authorization: a.headers.authorization ?? "",
        accept: "application/json",
      },
      body: form,
    });
    assert.equal(res.status, 413);
    const body = (await res.json()) as { error: string; error_description?: string };
    assert.equal(body.error, "payload_too_large");
    assert.match(String(body.error_description), /too large/i);
  });

  it("redirects browser icon form errors to the dashboard instead of dumping JSON", async () => {
    const loginRes = await fetch(`${env.url}/auth/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        username: "alessandro",
        password: env.passwords.alessandro,
      }),
    });
    assert.equal(loginRes.status, 200);
    const cookie = cookieFrom(loginRes, USER_COOKIE);
    assert.ok(cookie);

    const form = new FormData();
    form.append("icon", new Blob(["not-an-image"], { type: "text/plain" }), "x.txt");
    const res = await fetch(`${env.url}/api/bot-profile/icon`, {
      method: "POST",
      headers: { cookie },
      body: form,
      redirect: "manual",
    });
    assert.equal(res.status, 302);
    const location = res.headers.get("location") ?? "";
    assert.match(location, /^\/\?error=/);
    assert.doesNotMatch(location, /\{/);

    const dash = await fetch(`${env.url}${location}`, { headers: { cookie } });
    assert.equal(dash.status, 200);
    const html = await dash.text();
    assert.match(html, /class="flash error"/);
    assert.match(html, /PNG, JPEG, or WebP/);
    assert.doesNotMatch(html, /"error":/);
  });

  it("redirects oversized browser icon uploads instead of dumping JSON", async () => {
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

    const form = new FormData();
    form.append(
      "icon",
      new Blob([Buffer.alloc(env.config.maxUploadBytes + 1)], { type: "image/png" }),
      "big.png",
    );
    const res = await fetch(`${env.url}/api/bot-profile/icon`, {
      method: "POST",
      headers: { cookie },
      body: form,
      redirect: "manual",
    });
    assert.equal(res.status, 302);
    const location = res.headers.get("location") ?? "";
    assert.match(location, /^\/\?error=/);
    assert.match(decodeURIComponent(location), /too large/i);
    assert.doesNotMatch(location, /\{/);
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
