import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseConfig } from "../src/config.js";

const base = {
  admin: { username: "admin", passwordHash: "scrypt$x" },
  users: { alice: { passwordHash: "scrypt$x", backend: { type: "http", url: "http://127.0.0.1:1/mcp" } } },
};
const creds = { GITHUB_CLIENT_ID: "id", GITHUB_CLIENT_SECRET: "secret" };

describe("github config", () => {
  it("stays off without client credentials or when disabled", () => {
    assert.equal(parseConfig(base, {}).github, null);
    assert.equal(parseConfig({ ...base, github: { enabled: false } }, creds).github, null);
  });

  it("parses bootstrap admins with optional pinned numeric ids", () => {
    const github = parseConfig(base, { ...creds, GITHUB_BOOTSTRAP_ADMINS: " NLLPTRX:12345 , vntcpt,nllptrx" }).github;
    assert.deepEqual(github?.bootstrapAdmins, ["nllptrx", "vntcpt"]);
    assert.deepEqual(github?.bootstrapAdminIds, { nllptrx: "12345" });
    assert.equal(github?.seedUsers, true);
    assert.equal(github?.allowPasswordFallback, true);
  });

  it("rejects invalid bootstrap entries", () => {
    for (const value of ["-bad", "ok:abc", "ok:0", "ok:1:2", "one:42,two:42"]) {
      assert.throws(() => parseConfig(base, { ...creds, GITHUB_BOOTSTRAP_ADMINS: value }), /GITHUB_BOOTSTRAP_ADMINS/, value);
    }
  });

  it("requires a bootstrap admin when the password fallback is disabled", () => {
    assert.throws(
      () => parseConfig({ ...base, github: { allowPasswordFallback: false } }, creds),
      /requires GITHUB_BOOTSTRAP_ADMINS/,
    );
    const ok = parseConfig({ ...base, github: { allowPasswordFallback: false } }, { ...creds, GITHUB_BOOTSTRAP_ADMINS: "nllptrx" });
    assert.equal(ok.github?.allowPasswordFallback, false);
  });

  it("makes user passwords optional only when GitHub is on", () => {
    const users = { bob: { backend: { type: "http", url: "http://127.0.0.1:1/mcp" } } };
    assert.throws(() => parseConfig({ ...base, users }, {}), /passwordHash is required/);
    assert.equal(parseConfig({ ...base, users }, creds).users["bob"]?.passwordHash, "");
  });
});
