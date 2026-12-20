import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { ADMIN_COOKIE } from "../src/http/cookies.js";
import { cookieFrom, githubLogin, login, mcpInitialize, startTestEnv, type TestEnv } from "./helpers.js";

type Admin = { cookie: string; csrf: string };

async function passwordAdmin(env: TestEnv): Promise<Admin> {
  const res = await fetch(`${env.url}/admin/login`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({ username: "admin", password: env.passwords.admin }),
  });
  assert.equal(res.status, 200);
  const cookie = cookieFrom(res, ADMIN_COOKIE) ?? "";
  return { cookie, csrf: await csrfFor(env, cookie) };
}

async function csrfFor(env: TestEnv, cookie: string): Promise<string> {
  const html = await (await fetch(`${env.url}/admin`, { headers: { cookie } })).text();
  const csrf = /data-csrf="([^"]+)"/.exec(html)?.[1];
  assert.ok(csrf, "admin page must expose a CSRF token");
  return csrf;
}

function api(
  env: TestEnv,
  admin: Admin,
  method: string,
  path = "",
  body?: unknown,
  headers: Record<string, string> = {},
): Promise<Response> {
  return fetch(`${env.url}/admin/api/github-identities${path}`, {
    method,
    headers: {
      cookie: admin.cookie,
      accept: "application/json",
      "content-type": "application/json",
      origin: env.config.publicBaseUrl,
      "x-csrf-token": admin.csrf,
      ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

async function errorCode(res: Response): Promise<string> {
  return ((await res.json()) as { error: string }).error;
}

describe("admin github identities API", () => {
  let env: TestEnv;
  let admin: Admin;
  before(async () => {
    env = await startTestEnv({ github: { bootstrapAdmins: "octo-admin" } });
    admin = await passwordAdmin(env);
  });
  after(async () => {
    await env?.close();
  });

  it("requires an admin session", async () => {
    const res = await fetch(`${env.url}/admin/api/github-identities`);
    assert.equal(res.status, 401);
    const user = await login(env, "alessandro");
    const asUser = await fetch(`${env.url}/admin/api/github-identities`, { headers: user.headers });
    assert.equal(asUser.status, 401);
  });

  it("lists identities with mapped account display names", async () => {
    const res = await api(env, admin, "GET");
    assert.equal(res.status, 200);
    const body = (await res.json()) as {
      identities: Array<{ login: string; userId: string | null; displayName: string | null; bootstrap: boolean }>;
      accounts: Array<{ id: string; displayName: string }>;
      bootstrapAdmins: string[];
    };
    assert.deepEqual(body.bootstrapAdmins, ["octo-admin"]);
    const alessandro = body.identities.find((i) => i.login === "alessandro");
    assert.equal(alessandro?.displayName, "Alessandro bot");
    assert.equal(body.identities.find((i) => i.login === "octo-admin")?.bootstrap, true);
    assert.ok(body.accounts.some((a) => a.id === "valentina" && a.displayName === "Valentina bot"));
  });

  it("rejects mutations without CSRF token or from another origin", async () => {
    const noCsrf = await api(env, admin, "POST", "", { login: "nocsrf" }, { "x-csrf-token": "" });
    assert.equal(noCsrf.status, 403);
    assert.equal(await errorCode(noCsrf), "invalid_csrf");
    const wrongCsrf = await api(env, admin, "POST", "", { login: "nocsrf" }, { "x-csrf-token": "forged" });
    assert.equal(wrongCsrf.status, 403);
    const evil = await api(env, admin, "POST", "", { login: "nocsrf" }, { origin: "https://evil.example" });
    assert.equal(evil.status, 403);
    assert.equal(await errorCode(evil), "cross_origin");
    const noOrigin = await fetch(`${env.url}/admin/api/github-identities`, {
      method: "POST",
      headers: { cookie: admin.cookie, "content-type": "application/json", "x-csrf-token": admin.csrf },
      body: JSON.stringify({ login: "nocsrf" }),
    });
    assert.equal(noOrigin.status, 403);
    const viaReferer = await api(env, admin, "DELETE", "/does-not-exist", undefined, {
      origin: "",
      referer: `${env.config.publicBaseUrl}/admin`,
    });
    assert.equal(viaReferer.status, 404);
    assert.equal(env.gateway.store.getGithubIdentity("nocsrf"), null);
  });

  it("creates identities with validation and unique logins", async () => {
    const created = await api(env, admin, "POST", "", { login: "New-User", userId: "guest" });
    assert.equal(created.status, 201);
    const body = (await created.json()) as { identity: { login: string; userId: string; enabled: boolean } };
    assert.equal(body.identity.login, "new-user");
    assert.equal(body.identity.userId, "guest");
    assert.equal(body.identity.enabled, true);

    assert.equal(await errorCode(await api(env, admin, "POST", "", { login: "new-user" })), "identity_exists");
    for (const bad of ["-bad", "bad-", "a--b", "x".repeat(40), "white space", ""]) {
      const res = await api(env, admin, "POST", "", { login: bad });
      assert.equal(res.status, 400, bad);
      assert.equal(await errorCode(res), "invalid_login");
    }
    const unknown = await api(env, admin, "POST", "", { login: "ghost", userId: "nobody" });
    assert.equal(unknown.status, 400);
    assert.equal(await errorCode(unknown), "unknown_account");
    const proto = await api(env, admin, "POST", "", { login: "ghost", userId: "__proto__" });
    assert.equal(await errorCode(proto), "unknown_account");
    const badBool = await api(env, admin, "POST", "", { login: "ghost", enabled: "yes" });
    assert.equal(badBool.status, 400);

    const events = env.gateway.store.queryEvents({ type: "admin.identity.create" });
    assert.equal(events.length, 1);
    assert.equal(events[0]?.["user_id"], "admin");
  });

  it("protects bootstrap admins", async () => {
    for (const patch of [{ enabled: false }, { isAdmin: false }]) {
      const res = await api(env, admin, "PATCH", "/octo-admin", patch);
      assert.equal(res.status, 409);
      assert.equal(await errorCode(res), "bootstrap_admin");
    }
    const del = await api(env, admin, "DELETE", "/OCTO-ADMIN");
    assert.equal(del.status, 409);
    const remap = await api(env, admin, "PATCH", "/octo-admin", { userId: "guest" });
    assert.equal(remap.status, 200);
    assert.equal(env.gateway.store.getGithubIdentity("octo-admin")?.isAdmin, true);
  });

  it("rejects an opaque Origin and malformed login paths", async () => {
    const opaque = await api(env, admin, "POST", "", { login: "nullorigin" }, { origin: "null" });
    assert.equal(opaque.status, 403);
    const malformed = await api(env, admin, "DELETE", "/%zz");
    assert.equal(malformed.status, 400);
  });

  it("forbids framing admin pages", async () => {
    const res = await fetch(`${env.url}/admin`, { headers: { cookie: admin.cookie } });
    assert.equal(res.headers.get("x-frame-options"), "DENY");
    assert.match(res.headers.get("content-security-policy") ?? "", /frame-ancestors 'none'/);
  });

  it("returns 404 for unknown identities", async () => {
    const res = await api(env, admin, "PATCH", "/nobody-here", { enabled: false });
    assert.equal(res.status, 404);
  });

  it("revokes sessions, tokens and MCP sessions when an identity is disabled", async () => {
    const password = await login(env, "valentina");
    const viaGithub = await githubLogin(env, { id: 202, login: "valentina" }, "/");
    assert.equal(viaGithub.callback.status, 200);
    const init = await mcpInitialize(env, password.access);
    assert.equal(init.status, 200);
    const mcpSession = init.headers.get("mcp-session-id") ?? "";

    const res = await api(env, admin, "PATCH", "/valentina", { enabled: false });
    assert.equal(res.status, 200);
    const body = (await res.json()) as { revokedSessions: number };
    assert.ok(body.revokedSessions >= 2);
    assert.equal((await mcpInitialize(env, password.access)).status, 401);
    assert.notEqual(env.gateway.store.getMcpSession(mcpSession)?.terminatedAt, null);
    const refresh = await fetch(`${env.url}/auth/refresh`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ refresh_token: password.refresh }),
    });
    assert.equal(refresh.status, 401);
    const denied = await githubLogin(env, { id: 202, login: "valentina" }, "/");
    assert.equal(denied.callback.status, 403);

    const events = env.gateway.store.queryEvents({ type: "admin.identity.update" });
    const detail = String(events[0]?.["detail"]);
    assert.match(detail, /"revoked_user_id":"valentina"/);
    assert.doesNotMatch(detail, new RegExp(password.access));
  });

  it("revokes the previous account's sessions when the mapping changes", async () => {
    const before = await login(env, "alessandro");
    const res = await api(env, admin, "PATCH", "/alessandro", { userId: "guest" });
    assert.equal(res.status, 200);
    assert.equal((await mcpInitialize(env, before.access)).status, 401);
    const back = await api(env, admin, "PATCH", "/alessandro", { userId: "alessandro" });
    assert.equal(back.status, 200);
  });

  it("drops admin access as soon as a GitHub admin is demoted", async () => {
    await api(env, admin, "POST", "", { login: "helper-admin", isAdmin: true });
    const flow = await githubLogin(env, { id: 303, login: "helper-admin" }, "/admin");
    const cookie = cookieFrom(flow.callback, ADMIN_COOKIE) ?? "";
    assert.equal((await fetch(`${env.url}/admin`, { headers: { cookie }, redirect: "manual" })).status, 200);
    const helper = { cookie, csrf: await csrfFor(env, cookie) };
    const self = await api(env, helper, "PATCH", "/new-user", { enabled: false });
    assert.equal(self.status, 200);
    const events = env.gateway.store.queryEvents({ type: "admin.identity.update" });
    assert.equal(events[0]?.["user_id"], "github:helper-admin");

    const demote = await api(env, admin, "PATCH", "/helper-admin", { isAdmin: false });
    assert.equal(demote.status, 200);
    const after = await fetch(`${env.url}/admin`, { headers: { cookie }, redirect: "manual" });
    assert.equal(after.status, 302);
  });

  it("deletes identities and audits it", async () => {
    const res = await api(env, admin, "DELETE", "/new-user");
    assert.equal(res.status, 200);
    assert.equal(env.gateway.store.getGithubIdentity("new-user"), null);
    assert.equal(env.gateway.store.queryEvents({ type: "admin.identity.delete" }).length, 1);
  });

  it("renders the Utenti GitHub section with accounts and protected rows", async () => {
    const html = await (await fetch(`${env.url}/admin`, { headers: { cookie: admin.cookie } })).text();
    assert.match(html, /<h2>Utenti GitHub<\/h2>/);
    assert.match(html, /Alessandro bot \(alessandro\)/);
    assert.match(html, /<span class="badge">bootstrap<\/span>/);
  });
});

describe("admin github identities without bootstrap admins", () => {
  let env: TestEnv;
  let admin: Admin;
  before(async () => {
    env = await startTestEnv({ github: {} });
    admin = await passwordAdmin(env);
  });
  after(async () => {
    await env?.close();
  });

  it("refuses to demote, disable or delete the last enabled admin", async () => {
    assert.equal((await api(env, admin, "POST", "", { login: "solo-admin", isAdmin: true })).status, 201);
    for (const patch of [{ isAdmin: false }, { enabled: false }]) {
      const res = await api(env, admin, "PATCH", "/solo-admin", patch);
      assert.equal(res.status, 409);
      assert.equal(await errorCode(res), "last_admin");
    }
    assert.equal(await errorCode(await api(env, admin, "DELETE", "/solo-admin")), "last_admin");
    assert.equal((await api(env, admin, "POST", "", { login: "second-admin", isAdmin: true })).status, 201);
    assert.equal((await api(env, admin, "PATCH", "/solo-admin", { isAdmin: false })).status, 200);
  });
});

describe("admin github identities when GitHub is not configured", () => {
  let env: TestEnv;
  before(async () => {
    env = await startTestEnv();
  });
  after(async () => {
    await env?.close();
  });

  it("keeps the admin page unchanged and the API unavailable", async () => {
    const admin = await fetch(`${env.url}/admin/login`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({ username: "admin", password: env.passwords.admin }),
    });
    const cookie = cookieFrom(admin, ADMIN_COOKIE) ?? "";
    const html = await (await fetch(`${env.url}/admin`, { headers: { cookie } })).text();
    assert.doesNotMatch(html, /Utenti GitHub/);
    const res = await fetch(`${env.url}/admin/api/github-identities`, { headers: { cookie } });
    assert.equal(res.status, 404);
  });
});
