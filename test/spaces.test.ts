import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { after, before, describe, it } from "node:test";
import { USER_COOKIE } from "../src/http/cookies.js";
import { isTombstoneSpace } from "../src/spaces/client.js";
import { parseInviteLink } from "../src/spaces/invite.js";
import {
  friendlySpaceActionError,
  SPACE_SERVICE_UNAVAILABLE,
  SPACES_EMPTY,
  SPACES_UNAVAILABLE,
  spacesListEmptyMessage,
} from "../src/spaces/messages.js";
import { spaceDisplayName } from "../src/ui/html.js";
import { cookieFrom, login, startTestEnv, type TestEnv } from "./helpers.js";
import { parseList } from "../space-helper/server.mjs";

const HTTPS_INVITE = "https://invite.example.com/bafyreiabcdefgxyz#secretKeyValue99";
const ANYTYPE_INVITE = "anytype://invite/?cid=bafyreiabcdefgxyz&key=secretKeyValue99";
const INVITE_KEY = "secretKeyValue99";

describe("spaces", { concurrency: false }, () => {
  let env: TestEnv;
  before(async () => {
    env = await startTestEnv();
  });
  after(async () => {
    await env?.close();
  });

  it("parses supported invite formats and rejects junk", () => {
    assert.equal(parseInviteLink(HTTPS_INVITE).kind, "https");
    assert.equal(parseInviteLink(ANYTYPE_INVITE).kind, "anytype");
    assert.throws(() => parseInviteLink("https://invite.example.com/cid#key;rm -rf /"));
    assert.throws(() => parseInviteLink("anytype://invite/?cid=x&key=$(whoami)"));
    assert.throws(() => parseInviteLink("javascript:alert(1)"));
    assert.throws(() => parseInviteLink("http://invite.example.com/bafyreiabcdefgxyz#secretKeyValue99"));
  });

  it("lists spaces per user", async () => {
    const a = await login(env, "alessandro");
    const v = await login(env, "valentina");
    const resA = await fetch(`${env.url}/api/spaces`, { headers: a.headers });
    const resV = await fetch(`${env.url}/api/spaces`, { headers: v.headers });
    assert.equal(resA.status, 200);
    const bodyA = (await resA.json()) as { spaces: Array<{ id: string }> };
    const bodyV = (await resV.json()) as { spaces: Array<{ id: string }> };
    assert.ok(bodyA.spaces.some((s) => s.id === "alessandro-home"));
    assert.ok(bodyV.spaces.some((s) => s.id === "valentina-home"));
    assert.ok(!bodyA.spaces.some((s) => s.id === "valentina-home"));
    assert.ok(!bodyV.spaces.some((s) => s.id === "alessandro-home"));
  });

  it("joins via https and anytype invite links", async () => {
    const a = await login(env, "alessandro");
    const v = await login(env, "valentina");

    const httpsJoin = await fetch(`${env.url}/api/spaces/join`, {
      method: "POST",
      headers: a.headers,
      body: JSON.stringify({ invite: HTTPS_INVITE }),
    });
    assert.equal(httpsJoin.status, 200);
    const httpsBody = (await httpsJoin.json()) as { status: string; space_id: string };
    assert.equal(httpsBody.status, "joined");
    assert.equal(httpsBody.space_id, "alessandro-joined");
    assert.ok(env.helperA.lastJoin?.startsWith("https://invite.example.com/"));
    assert.equal(JSON.stringify(httpsBody).includes(INVITE_KEY), false);
    assert.equal(JSON.stringify(httpsBody).includes(HTTPS_INVITE), false);

    const anyJoin = await fetch(`${env.url}/api/spaces/join`, {
      method: "POST",
      headers: v.headers,
      body: JSON.stringify({ invite: ANYTYPE_INVITE }),
    });
    assert.equal(anyJoin.status, 200);
    const anyBody = (await anyJoin.json()) as { status: string };
    assert.equal(anyBody.status, "joined");
    assert.ok(env.helperB.lastJoin?.startsWith("anytype://invite/"));
  });

  it("rejects malformed invite links with 400", async () => {
    const a = await login(env, "alessandro");
    for (const invite of [
      "not-a-link",
      "https://invite.example.com/cid#key;reboot",
      "anytype://invite/?cid=ab&key=short",
      "$(whoami)",
    ]) {
      const res = await fetch(`${env.url}/api/spaces/join`, {
        method: "POST",
        headers: a.headers,
        body: JSON.stringify({ invite }),
      });
      assert.equal(res.status, 400, invite);
    }
  });

  it("marks protected spaces and rejects leaving them", async () => {
    const a = await login(env, "alessandro");
    const listed = await fetch(`${env.url}/api/spaces`, { headers: a.headers });
    const body = (await listed.json()) as {
      spaces: Array<{ id: string; name: string; protected: boolean }>;
    };
    const home = body.spaces.find((s) => s.id === "alessandro-home");
    const unnamed = body.spaces.find((s) => s.id === "alessandro-unnamed");
    assert.equal(home?.protected, true);
    assert.equal(unnamed?.protected, false);
    assert.equal(unnamed?.name, "");

    const leave = await fetch(`${env.url}/api/spaces/alessandro-home`, {
      method: "DELETE",
      headers: a.headers,
    });
    assert.equal(leave.status, 400);
    const err = (await leave.json()) as { error: string; error_description: string };
    assert.equal(err.error, "protected_space");
    assert.match(err.error_description, /Personal space cannot be left/);

    const postLeave = await fetch(`${env.url}/api/spaces/alessandro-home/leave`, {
      method: "POST",
      headers: a.headers,
    });
    assert.equal(postLeave.status, 400);
    const postErr = (await postLeave.json()) as { error: string };
    assert.equal(postErr.error, "protected_space");

    const still = await fetch(`${env.url}/api/spaces`, { headers: a.headers });
    const stillBody = (await still.json()) as { spaces: Array<{ id: string }> };
    assert.ok(stillBody.spaces.some((s) => s.id === "alessandro-home"));
  });

  it("renders unnamed/protected labels and does not offer Leave on protected spaces", async () => {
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
    const dash = await fetch(`${env.url}/`, { headers: { cookie } });
    const html = await dash.text();
    assert.match(html, /Personal space/);
    assert.match(html, /Unnamed space/);
    assert.match(html, />Protected</);
    assert.match(html, /class="space-id"/);
    assert.match(html, /class="table-actions"/);
    assert.equal(html.includes(`action="/api/spaces/alessandro-home/leave"`), false);
    assert.ok(html.includes(`action="/api/spaces/alessandro-unnamed/leave"`));
  });

  it("leaves a space", async () => {
    const a = await login(env, "alessandro");
    const res = await fetch(`${env.url}/api/spaces/alessandro-unnamed`, {
      method: "DELETE",
      headers: a.headers,
    });
    assert.equal(res.status, 200);
    const listed = await fetch(`${env.url}/api/spaces`, { headers: a.headers });
    const body = (await listed.json()) as { spaces: Array<{ id: string }> };
    assert.ok(!body.spaces.some((s) => s.id === "alessandro-unnamed"));
    assert.ok(body.spaces.some((s) => s.id === "alessandro-home"));
  });

  it("maps empty space names to Personal space or Unnamed space", () => {
    assert.equal(
      spaceDisplayName({ id: "abc", name: "", protected: true }),
      "Personal space",
    );
    assert.equal(
      spaceDisplayName({ id: "abc", name: "abc", protected: false }),
      "Unnamed space",
    );
    assert.equal(
      spaceDisplayName({ id: "abc", name: "Work", protected: false }),
      "Work",
    );
  });

  it("parses anytype space list --json nested result.spaces", () => {
    const parsed = parseList(
      JSON.stringify({
        schema_version: 1,
        state: "ok",
        result: {
          account_id: "acc",
          spaces: [
            { id: "bafyreiabcdefghijk", name: "", state: "Ok" },
            { id: "bafyreisecondspace", name: "Team", state: "Active" },
          ],
        },
      }),
    );
    assert.deepEqual(parsed, [
      { id: "bafyreiabcdefghijk", name: "", status: "Ok" },
      { id: "bafyreisecondspace", name: "Team", status: "Active" },
    ]);
    const top = parseList(JSON.stringify({ spaces: [{ id: "x", name: "Y", status: "ok" }] }));
    assert.deepEqual(top, [{ id: "x", name: "Y", status: "ok" }]);
  });

  it("treats removed/deleted/SpaceDeleted rows as tombstones", () => {
    assert.equal(isTombstoneSpace({ id: "a", state: "removed" }), true);
    assert.equal(isTombstoneSpace({ id: "a", state: "REMOVED" }), true);
    assert.equal(isTombstoneSpace({ id: "a", status: "deleted" }), true);
    assert.equal(isTombstoneSpace({ id: "a", account_status: "SpaceDeleted" }), true);
    assert.equal(isTombstoneSpace({ id: "a", accountStatus: "spacedeleted" }), true);
    assert.equal(isTombstoneSpace({ id: "a", state: "joined" }), false);
    assert.equal(isTombstoneSpace({ id: "a", state: "active" }), false);
    assert.equal(isTombstoneSpace({ id: "a", status: "ok" }), false);
  });

  it("omits removed and SpaceDeleted spaces from parseList", () => {
    const parsed = parseList(
      JSON.stringify({
        result: {
          spaces: [
            { id: "alive-joined", name: "Team", state: "joined" },
            { id: "gone-removed", name: "Old", state: "removed" },
            { id: "gone-deleted", name: "Gone", state: "Deleted" },
            { id: "gone-account", name: "Tomb", state: "Ok", account_status: "SpaceDeleted" },
            { id: "alive-active", name: "Home", state: "active" },
            { id: "gone-account-camel", name: "Tomb2", accountStatus: "SpaceDeleted" },
          ],
        },
      }),
    );
    assert.deepEqual(
      parsed.map((s) => s.id),
      ["alive-joined", "alive-active"],
    );
    const table = parseList(
      ["ID NAME STATUS", "keep Work joined", "drop Old removed", "keep2 Home active"].join("\n"),
    );
    assert.deepEqual(
      table.map((s) => s.id),
      ["keep", "keep2"],
    );
  });

  it("hides tombstone spaces from API and HTML listings", async () => {
    const extras = [
      {
        id: "alessandro-removed",
        name: "Removed tombstone",
        status: "removed",
        state: "removed",
      },
      {
        id: "alessandro-spacedeleted",
        name: "Account deleted",
        status: "ok",
        account_status: "SpaceDeleted",
      },
      { id: "alessandro-active", name: "Work", status: "joined", state: "joined" },
    ] as const;
    for (const space of extras) {
      env.helperA.spaces.set(space.id, { ...space });
    }
    try {
      const a = await login(env, "alessandro");
      const listed = await fetch(`${env.url}/api/spaces`, { headers: a.headers });
      assert.equal(listed.status, 200);
      const body = (await listed.json()) as { spaces: Array<{ id: string }> };
      const ids = body.spaces.map((s) => s.id);
      assert.ok(ids.includes("alessandro-home"));
      assert.ok(ids.includes("alessandro-active"));
      assert.equal(ids.includes("alessandro-removed"), false);
      assert.equal(ids.includes("alessandro-spacedeleted"), false);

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
      for (const path of ["/", "/spaces"] as const) {
        const page = await fetch(`${env.url}${path}`, { headers: { cookie } });
        const html = await page.text();
        assert.match(html, /alessandro-home/);
        assert.match(html, /alessandro-active/);
        assert.doesNotMatch(html, /alessandro-removed/);
        assert.doesNotMatch(html, /alessandro-spacedeleted/);
        assert.doesNotMatch(html, /Removed tombstone/);
        assert.doesNotMatch(html, /Account deleted/);
      }
    } finally {
      for (const space of extras) {
        env.helperA.spaces.delete(space.id);
      }
    }
  });

  it("records join/leave in the audit log without invite keys", async () => {
    const a = await login(env, "alessandro");
    await fetch(`${env.url}/api/spaces/join`, {
      method: "POST",
      headers: a.headers,
      body: JSON.stringify({ invite: HTTPS_INVITE }),
    });
    const jsonl = await readFile(env.config.auditLogPath, "utf8");
    assert.match(jsonl, /spaces\.join/);
    assert.doesNotMatch(jsonl, new RegExp(INVITE_KEY));
    assert.doesNotMatch(jsonl, /alessandro-pass/);
    assert.doesNotMatch(jsonl, /Bearer /);
  });

  it("maps empty and transient helper failures to friendly list copy", () => {
    assert.equal(spacesListEmptyMessage(null), SPACES_EMPTY);
    assert.equal(spacesListEmptyMessage("fetch failed"), SPACES_UNAVAILABLE);
    assert.equal(
      spacesListEmptyMessage("space helper unreachable: fetch failed"),
      SPACES_UNAVAILABLE,
    );
    assert.equal(friendlySpaceActionError("fetch failed"), SPACE_SERVICE_UNAVAILABLE);
    assert.equal(
      friendlySpaceActionError("space helper unreachable: fetch failed"),
      SPACE_SERVICE_UNAVAILABLE,
    );
    assert.equal(friendlySpaceActionError("Personal space cannot be left"), "Personal space cannot be left");
  });

  it("returns No spaces available instead of fetch failed when the helper is empty", async () => {
    env.helperA.listMode = "empty";
    try {
      const a = await login(env, "alessandro");
      const res = await fetch(`${env.url}/api/spaces`, { headers: a.headers });
      assert.equal(res.status, 200);
      const body = (await res.json()) as { spaces: unknown[]; message?: string };
      assert.deepEqual(body.spaces, []);
      assert.equal(body.message, SPACES_EMPTY);
      assert.equal(JSON.stringify(body).includes("fetch failed"), false);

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
      const page = await fetch(`${env.url}/spaces`, { headers: { cookie } });
      const html = await page.text();
      assert.match(html, /No spaces available/);
      assert.doesNotMatch(html, /fetch failed/);
      assert.doesNotMatch(html, /class="flash error"/);
    } finally {
      env.helperA.listMode = "ok";
    }
  });

  it("returns a friendly empty state when the space helper is unreachable", async () => {
    env.helperA.listMode = "drop";
    try {
      const a = await login(env, "alessandro");
      const res = await fetch(`${env.url}/api/spaces`, { headers: a.headers });
      assert.equal(res.status, 200);
      const body = (await res.json()) as { spaces: unknown[]; message?: string };
      assert.deepEqual(body.spaces, []);
      assert.equal(body.message, SPACES_UNAVAILABLE);
      assert.equal(JSON.stringify(body).toLowerCase().includes("fetch failed"), false);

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
      const page = await fetch(`${env.url}/`, { headers: { cookie } });
      const html = await page.text();
      assert.match(html, /No spaces available right now/);
      assert.doesNotMatch(html, /fetch failed/);
      assert.doesNotMatch(html, /class="flash error"/);
    } finally {
      env.helperA.listMode = "ok";
    }
  });

  it("sanitizes fetch failed on Join while keeping the action error", async () => {
    env.helperA.joinMode = "drop";
    try {
      const a = await login(env, "alessandro");
      const res = await fetch(`${env.url}/api/spaces/join`, {
        method: "POST",
        headers: a.headers,
        body: JSON.stringify({ invite: HTTPS_INVITE }),
      });
      assert.equal(res.status, 503);
      const body = (await res.json()) as { error: string; error_description: string };
      assert.equal(body.error, "space_helper_error");
      assert.equal(body.error_description, SPACE_SERVICE_UNAVAILABLE);
      assert.equal(body.error_description.includes("fetch failed"), false);
    } finally {
      env.helperA.joinMode = "ok";
    }
  });
});
