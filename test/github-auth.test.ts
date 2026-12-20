import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { pkceS256, randomToken } from "../src/crypto.js";
import { ADMIN_COOKIE, USER_COOKIE } from "../src/http/cookies.js";
import {
  cookieFrom,
  githubCallback,
  githubLogin,
  mcpInitialize,
  startTestEnv,
  type TestEnv,
} from "./helpers.js";

const ALESSANDRO = { id: 101, login: "alessandro" };
const VALENTINA = { id: 102, login: "Valentina" };
const BOOT_ADMIN = { id: 900, login: "octo-admin" };

async function auditTypes(env: TestEnv, type: string): Promise<Array<Record<string, unknown>>> {
  return env.gateway.store.queryEvents({ type }) as Array<Record<string, unknown>>;
}

describe("github login not configured", () => {
  let env: TestEnv;
  before(async () => {
    env = await startTestEnv();
  });
  after(async () => {
    await env?.close();
  });

  it("keeps password-only pages and hides GitHub routes", async () => {
    assert.equal(env.config.github, null);
    const page = await (await fetch(`${env.url}/login`)).text();
    assert.doesNotMatch(page, /GitHub/);
    assert.match(page, /name="password"/);
    const adminPage = await (await fetch(`${env.url}/admin/login`)).text();
    assert.doesNotMatch(adminPage, /GitHub/);
    const start = await fetch(`${env.url}/oauth/github/start`, { redirect: "manual" });
    assert.equal(start.status, 404);
    const callback = await fetch(`${env.url}/oauth/github/callback?code=x&state=y`);
    assert.equal(callback.status, 404);
  });

  it("creates the identity table without seeding it", () => {
    assert.deepEqual(env.gateway.store.listGithubIdentities(), []);
  });
});

describe("github login flow", () => {
  let env: TestEnv;
  before(async () => {
    env = await startTestEnv({ github: { bootstrapAdmins: "octo-admin" } });
  });
  after(async () => {
    await env?.close();
  });

  it("shows Continue with GitHub next to the password fallback", async () => {
    const page = await (await fetch(`${env.url}/login`)).text();
    assert.match(page, /Continua con GitHub/);
    assert.match(page, /href="\/oauth\/github\/start\?next=%2F"/);
    assert.match(page, /name="password"/);
    assert.match(page, /<svg class="gh-mark"/);
    const adminPage = await (await fetch(`${env.url}/admin/login`)).text();
    assert.match(adminPage, /href="\/oauth\/github\/start\?next=%2Fadmin"/);
  });

  it("redirects to GitHub with state, S256 PKCE, read:user and a scoped state cookie", async () => {
    const res = await fetch(`${env.url}/oauth/github/start?next=%2Flogin`, { redirect: "manual" });
    assert.equal(res.status, 302);
    const location = new URL(res.headers.get("location") ?? "");
    assert.equal(`${location.origin}${location.pathname}`, `${env.github?.url}/login/oauth/authorize`);
    assert.equal(location.searchParams.get("client_id"), env.github?.clientId);
    assert.equal(location.searchParams.get("scope"), "read:user");
    assert.equal(location.searchParams.get("code_challenge_method"), "S256");
    assert.match(location.searchParams.get("code_challenge") ?? "", /^[A-Za-z0-9_-]{43}$/);
    assert.ok((location.searchParams.get("state") ?? "").length >= 32);
    assert.equal(location.searchParams.get("redirect_uri"), `${env.config.publicBaseUrl}/oauth/github/callback`);
    const raw = res.headers.getSetCookie().find((c) => c.startsWith("agw_gh=")) ?? "";
    assert.match(raw, /HttpOnly/);
    assert.match(raw, /SameSite=Lax/);
    assert.match(raw, /Path=\/oauth\/github/);
    assert.match(raw, /Max-Age=600/);
    assert.doesNotMatch(raw, /Secure/);
  });

  it("rejects open redirects in next", async () => {
    for (const next of ["https://evil.example/", "//evil.example/", "/\\evil.example", "/api/spaces", "javascript:alert(1)"]) {
      const res = await fetch(`${env.url}/oauth/github/start?next=${encodeURIComponent(next)}`, {
        redirect: "manual",
      });
      assert.equal(res.status, 400, next);
    }
  });

  it("signs in to /login with the mapped account and the same session kind as password login", async () => {
    const flow = await githubLogin(env, ALESSANDRO, "/login");
    assert.equal(flow.callback.status, 200);
    const page = await flow.callback.text();
    assert.match(page, /Tokens issued/);
    assert.doesNotMatch(page, /Should Not Be Echoed/);
    const cookie = cookieFrom(flow.callback, USER_COOKIE);
    assert.ok(cookie);
    const cleared = flow.callback.headers.getSetCookie().find((c) => c.startsWith("agw_gh="));
    assert.match(cleared ?? "", /Max-Age=0/);
    const sessions = (await (
      await fetch(`${env.url}/auth/sessions`, { headers: { cookie: cookie ?? "" } })
    ).json()) as Array<{ kind: string }>;
    assert.ok(sessions.some((s) => s.kind === "login"));
    const access = decodeURIComponent((cookie ?? "").split("=")[1] ?? "");
    assert.equal((await mcpInitialize(env, access)).status, 200);
    const identity = env.gateway.store.getGithubIdentity("alessandro");
    assert.equal(identity?.githubId, "101");
    assert.ok(identity?.lastLoginAt);
    const logins = await auditTypes(env, "auth.login");
    assert.ok(logins.some((e) => e["user_id"] === "alessandro" && String(e["detail"]).includes("github")));
  });

  it("never sends the client secret or GitHub tokens to the audit log", async () => {
    const log = await readFile(join(env.dir, "audit.jsonl"), "utf8");
    assert.ok(!log.includes(env.github?.clientSecret ?? "missing"));
    for (const req of env.github?.tokenRequests ?? []) {
      assert.ok(!log.includes(String(req["code"])));
      assert.ok(!log.includes(String(req["code_verifier"])));
    }
  });

  it("continues an OAuth /authorize request to the consent page and issues working tokens", async () => {
    const verifier = randomToken();
    const query = new URLSearchParams({
      response_type: "code",
      client_id: "loopback-client",
      redirect_uri: "http://127.0.0.1:9/callback",
      code_challenge: pkceS256(verifier),
      code_challenge_method: "S256",
      state: "client-state",
    });
    const authorizePath = `/authorize?${query.toString()}`;
    const loginPage = await (await fetch(`${env.url}${authorizePath}`)).text();
    assert.match(loginPage, /Continua con GitHub/);
    assert.ok(loginPage.includes(`next=${encodeURIComponent(authorizePath).replaceAll("&", "&amp;")}`));

    const flow = await githubLogin(env, VALENTINA, authorizePath);
    assert.equal(flow.callback.status, 302);
    assert.equal(flow.callback.headers.get("location"), authorizePath);
    const cookie = cookieFrom(flow.callback, USER_COOKIE) ?? "";
    const consent = await fetch(`${env.url}${authorizePath}`, { headers: { cookie } });
    const consentHtml = await consent.text();
    assert.match(consentHtml, /Authorize application/);
    assert.match(consentHtml, /<span>valentina<\/span>/);

    const allow = await fetch(`${env.url}${authorizePath}`, {
      method: "POST",
      redirect: "manual",
      headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
      body: "consent=allow",
    });
    assert.equal(allow.status, 302);
    const code = new URL(allow.headers.get("location") ?? "").searchParams.get("code") ?? "";
    const token = await fetch(`${env.url}/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        client_id: "loopback-client",
        redirect_uri: "http://127.0.0.1:9/callback",
        code_verifier: verifier,
      }).toString(),
    });
    assert.equal(token.status, 200);
    const tokens = (await token.json()) as { access_token: string };
    const init = await mcpInitialize(env, tokens.access_token);
    assert.equal(init.status, 200);
    const body = (await init.json()) as { result?: { serverInfo?: { name?: string } } };
    assert.equal(body.result?.serverInfo?.name, "Valentina bot");
  });

  it("opens /admin for an admin identity", async () => {
    const flow = await githubLogin(env, BOOT_ADMIN, "/admin");
    assert.equal(flow.callback.status, 302);
    assert.equal(flow.callback.headers.get("location"), "/admin");
    const cookie = cookieFrom(flow.callback, ADMIN_COOKIE) ?? "";
    assert.ok(cookie);
    const page = await fetch(`${env.url}/admin`, { headers: { cookie } });
    assert.equal(page.status, 200);
    const html = await page.text();
    assert.match(html, /Utenti GitHub/);
    assert.match(html, /@octo-admin/);
  });

  it("denies /admin to a non-admin identity with the generic page", async () => {
    const flow = await githubLogin(env, ALESSANDRO, "/admin");
    assert.equal(flow.callback.status, 403);
    assert.equal(cookieFrom(flow.callback, ADMIN_COOKIE), null);
    assert.match(await flow.callback.text(), /Accesso non consentito/);
  });

  it("denies unknown identities without echoing GitHub data", async () => {
    const flow = await githubLogin(env, { id: 555, login: "stranger-danger" }, "/login");
    assert.equal(flow.callback.status, 403);
    const html = await flow.callback.text();
    assert.match(html, /Accesso non consentito/);
    assert.doesNotMatch(html, /stranger-danger|Should Not Be Echoed|555/);
    assert.equal(cookieFrom(flow.callback, USER_COOKIE), null);
    const denied = await auditTypes(env, "auth.github.denied");
    assert.ok(denied.some((e) => String(e["detail"]).includes("unknown_identity")));
  });

  it("denies admin-only identities on the user path", async () => {
    const flow = await githubLogin(env, BOOT_ADMIN, "/login");
    assert.equal(flow.callback.status, 403);
    const denied = await auditTypes(env, "auth.github.denied");
    assert.ok(denied.some((e) => String(e["detail"]).includes("unmapped_identity")));
  });

  it("denies disabled identities", async () => {
    env.gateway.store.updateGithubIdentity("guest", { enabled: false });
    const flow = await githubLogin(env, { id: 103, login: "guest" }, "/login");
    assert.equal(flow.callback.status, 403);
    env.gateway.store.updateGithubIdentity("guest", { enabled: true });
  });

  it("pins the GitHub id and refuses a renamed account taking over the login", async () => {
    const takeover = await githubLogin(env, { id: 999, login: "alessandro" }, "/login");
    assert.equal(takeover.callback.status, 403);
    const denied = await auditTypes(env, "auth.github.denied");
    assert.ok(denied.some((e) => String(e["detail"]).includes("github_id_mismatch")));
    assert.equal(env.gateway.store.getGithubIdentity("alessandro")?.githubId, "101");
  });

  it("sends a failed consent login back to the original authorization request", async () => {
    const authorizePath = `/authorize?${new URLSearchParams({
      response_type: "code",
      client_id: "loopback-client",
      redirect_uri: "http://127.0.0.1:9/callback",
      code_challenge: pkceS256(randomToken()),
      code_challenge_method: "S256",
    }).toString()}`;
    const flow = await githubLogin(env, { id: 556, login: "stranger-two" }, authorizePath);
    assert.equal(flow.callback.status, 403);
    const html = await flow.callback.text();
    assert.ok(html.includes(`href="${authorizePath.replaceAll("&", "&amp;")}"`));
  });

  it("rejects a tampered state, a missing state cookie and a replayed state", async () => {
    const tampered = await githubLogin(env, ALESSANDRO, "/login", { tamperState: true });
    assert.equal(tampered.callback.status, 400);
    assert.match(await tampered.callback.text(), /Accesso non riuscito/);

    const noCookie = await githubLogin(env, ALESSANDRO, "/login", { dropCookie: true });
    assert.equal(noCookie.callback.status, 400);

    const ok = await githubLogin(env, ALESSANDRO, "/login");
    assert.equal(ok.callback.status, 200);
    const replay = await githubCallback(env, {
      code: env.github?.authorize(ALESSANDRO, "x", "y") ?? "",
      state: ok.state,
      cookie: ok.stateCookie,
    });
    assert.equal(replay.status, 400);
    const failed = await auditTypes(env, "auth.github.failed");
    const reasons = failed.map((e) => String(e["detail"]));
    assert.ok(reasons.some((d) => d.includes("unknown_state")));
    assert.ok(reasons.some((d) => d.includes("state_binding_mismatch")));
  });
});

describe("github password fallback disabled", () => {
  let env: TestEnv;
  before(async () => {
    env = await startTestEnv({
      github: { bootstrapAdmins: "octo-admin", block: { allowPasswordFallback: false } },
    });
  });
  after(async () => {
    await env?.close();
  });

  it("hides password forms and refuses password logins", async () => {
    const page = await (await fetch(`${env.url}/login`)).text();
    assert.match(page, /Continua con GitHub/);
    assert.doesNotMatch(page, /name="password"/);
    const adminPage = await (await fetch(`${env.url}/admin/login`)).text();
    assert.doesNotMatch(adminPage, /name="password"/);
    const res = await fetch(`${env.url}/auth/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "alessandro", password: env.passwords.alessandro }),
    });
    assert.equal(res.status, 403);
    const admin = await fetch(`${env.url}/admin/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "admin", password: env.passwords.admin }),
    });
    assert.equal(admin.status, 403);
  });

  it("still signs in through GitHub", async () => {
    const flow = await githubLogin(env, ALESSANDRO, "/");
    assert.equal(flow.callback.status, 200);
    assert.ok(cookieFrom(flow.callback, USER_COOKIE));
  });
});

describe("github identity seeding", () => {
  let env: TestEnv;
  before(async () => {
    env = await startTestEnv({ github: { bootstrapAdmins: "octo-admin,alessandro" } });
  });
  after(async () => {
    await env?.close();
  });

  const reseed = () =>
    env.gateway.store.seedGithubIdentities({
      userIds: Object.keys(env.config.users),
      seedUsers: true,
      bootstrapAdmins: env.config.github?.bootstrapAdmins ?? [],
      bootstrapAdminIds: env.config.github?.bootstrapAdminIds ?? {},
      isValidLogin: () => true,
    });

  it("maps every config user to the same-named GitHub login and marks bootstrap admins", () => {
    const rows = env.gateway.store.listGithubIdentities();
    assert.deepEqual(
      rows.map((r) => [r.githubLogin, r.userId, r.enabled, r.isAdmin]),
      [
        ["alessandro", "alessandro", true, true],
        ["guest", "guest", true, false],
        ["octo-admin", null, true, true],
        ["valentina", "valentina", true, false],
      ],
    );
  });

  it("is idempotent and never overwrites admin edits or resurrects deleted logins", () => {
    const store = env.gateway.store;
    store.updateGithubIdentity("valentina", { userId: "guest", enabled: false });
    store.deleteGithubIdentity("guest");
    store.updateGithubIdentity("octo-admin", { isAdmin: false, enabled: false });
    reseed();
    reseed();
    const rows = store.listGithubIdentities();
    assert.equal(rows.length, 3);
    const valentina = store.getGithubIdentity("valentina");
    assert.equal(valentina?.userId, "guest");
    assert.equal(valentina?.enabled, false);
    assert.equal(store.getGithubIdentity("guest"), null);
    const boot = store.getGithubIdentity("octo-admin");
    assert.equal(boot?.isAdmin, true);
    assert.equal(boot?.enabled, true);
  });
});

describe("github deliberate enrollment", () => {
  let env: TestEnv;
  before(async () => {
    env = await startTestEnv({
      github: { bootstrapAdmins: "octo-admin:900,alessandro", block: { seedUsers: false } },
    });
  });
  after(async () => {
    await env?.close();
  });

  it("seeds only bootstrap admins and pins their configured GitHub id", () => {
    const rows = env.gateway.store.listGithubIdentities();
    assert.deepEqual(
      rows.map((r) => [r.githubLogin, r.userId, r.githubId, r.isAdmin]),
      [
        ["alessandro", "alessandro", null, true],
        ["octo-admin", null, "900", true],
      ],
    );
  });

  it("keeps config users without an approved mapping out of GitHub login", async () => {
    const flow = await githubLogin(env, { id: 102, login: "valentina" }, "/login");
    assert.equal(flow.callback.status, 403);
    const password = await fetch(`${env.url}/auth/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "valentina", password: env.passwords.valentina }),
    });
    assert.equal(password.status, 200);
  });

  it("fails seeding with a clear error when a pinned id already belongs to another identity", () => {
    const store = env.gateway.store;
    store.insertGithubIdentity({ login: "squatter", userId: null, enabled: true, isAdmin: false });
    const squatter = store.getGithubIdentity("squatter");
    store.recordGithubLogin(squatter?.id ?? 0, "777");
    assert.throws(
      () =>
        store.seedGithubIdentities({
          userIds: [],
          seedUsers: false,
          bootstrapAdmins: ["octo-admin"],
          bootstrapAdminIds: { "octo-admin": "777" },
          isValidLogin: () => true,
        }),
      /already pinned to "squatter"/,
    );
    assert.equal(store.getGithubIdentity("octo-admin")?.githubId, "900");
    store.deleteGithubIdentity("squatter");
  });

  it("refuses a bootstrap admin login whose GitHub id does not match the pinned one", async () => {
    const takeover = await githubLogin(env, { id: 901, login: "octo-admin" }, "/admin");
    assert.equal(takeover.callback.status, 403);
    const real = await githubLogin(env, { id: 900, login: "octo-admin" }, "/admin");
    assert.equal(real.callback.status, 302);
  });
});
