import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { after, before, describe, it } from "node:test";
import { parseInviteLink } from "../src/spaces/invite.js";
import { login, startTestEnv, type TestEnv } from "./helpers.js";

const HTTPS_INVITE = "https://invite.example.com/bafyreiabcdefgxyz#secretKeyValue99";
const ANYTYPE_INVITE = "anytype://invite/?cid=bafyreiabcdefgxyz&key=secretKeyValue99";
const INVITE_KEY = "secretKeyValue99";

describe("spaces", () => {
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

  it("leaves a space", async () => {
    const a = await login(env, "alessandro");
    const res = await fetch(`${env.url}/api/spaces/alessandro-home`, {
      method: "DELETE",
      headers: a.headers,
    });
    assert.equal(res.status, 200);
    const listed = await fetch(`${env.url}/api/spaces`, { headers: a.headers });
    const body = (await listed.json()) as { spaces: Array<{ id: string }> };
    assert.ok(!body.spaces.some((s) => s.id === "alessandro-home"));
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
});
