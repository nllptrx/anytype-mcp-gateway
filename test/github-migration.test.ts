import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, before, describe, it } from "node:test";
import { randomToken, sha256Hex } from "../src/crypto.js";
import { Store } from "../src/store.js";
import { mcpInitialize, startTestEnv, type TestEnv } from "./helpers.js";

const LEGACY_SCHEMA = `
  CREATE TABLE sessions (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL, last_seen_at INTEGER NOT NULL, revoked_at INTEGER, user_agent TEXT,
    ip TEXT, kind TEXT NOT NULL);
  CREATE INDEX idx_sessions_user ON sessions(user_id);
  CREATE TABLE access_tokens (token_hash TEXT PRIMARY KEY, session_id TEXT NOT NULL, user_id TEXT NOT NULL,
    expires_at INTEGER NOT NULL, revoked_at INTEGER);
  CREATE INDEX idx_access_session ON access_tokens(session_id);
  CREATE TABLE refresh_tokens (token_hash TEXT PRIMARY KEY, session_id TEXT NOT NULL, user_id TEXT NOT NULL,
    family_id TEXT NOT NULL, expires_at INTEGER NOT NULL, revoked_at INTEGER, replaced_by TEXT);
  CREATE INDEX idx_refresh_family ON refresh_tokens(family_id);
  CREATE INDEX idx_refresh_session ON refresh_tokens(session_id);
  CREATE TABLE mcp_sessions (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, auth_session_id TEXT,
    protocol_version TEXT, upstream_session_id TEXT, created_at INTEGER NOT NULL,
    last_seen_at INTEGER NOT NULL, terminated_at INTEGER);
  CREATE INDEX idx_mcp_user ON mcp_sessions(user_id);
  CREATE TABLE oauth_codes (code_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL, session_id TEXT,
    client_id TEXT NOT NULL, redirect_uri TEXT NOT NULL, code_challenge TEXT NOT NULL,
    code_challenge_method TEXT NOT NULL, resource TEXT, scope TEXT, expires_at INTEGER NOT NULL, used_at INTEGER);
  CREATE TABLE oauth_clients (client_id TEXT PRIMARY KEY, client_secret_hash TEXT, client_name TEXT,
    redirect_uris TEXT NOT NULL, created_at INTEGER NOT NULL);
  CREATE TABLE admin_sessions (id TEXT PRIMARY KEY, username TEXT NOT NULL, token_hash TEXT NOT NULL,
    created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, revoked_at INTEGER);
  CREATE TABLE events (id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, user_id TEXT,
    session_id TEXT, mcp_session_id TEXT, type TEXT NOT NULL, action_class TEXT NOT NULL, method TEXT,
    tool_name TEXT, space_id TEXT, spaces TEXT, status TEXT, latency_ms INTEGER, ip TEXT, detail TEXT);
  CREATE INDEX idx_events_ts ON events(ts);
  CREATE INDEX idx_events_user ON events(user_id);
  CREATE INDEX idx_events_type ON events(type);
`;

const LEGACY_TABLES = [
  "sessions",
  "access_tokens",
  "refresh_tokens",
  "mcp_sessions",
  "oauth_codes",
  "oauth_clients",
  "admin_sessions",
  "events",
];

function snapshot(dbPath: string): Record<string, unknown[]> {
  const db = new DatabaseSync(dbPath);
  try {
    return Object.fromEntries(
      LEGACY_TABLES.map((table) => [table, db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()]),
    );
  } finally {
    db.close();
  }
}

describe("github_identities migration on a legacy database", () => {
  let env: TestEnv;
  let dir: string;
  let before0: Record<string, unknown[]>;
  const access = randomToken();
  const refresh = randomToken();

  before(async () => {
    dir = await mkdtemp(join(tmpdir(), "agw-legacy-"));
    const dbPath = join(dir, "gateway.db");
    const db = new DatabaseSync(dbPath);
    db.exec(LEGACY_SCHEMA);
    const now = Date.now();
    db.prepare(
      `INSERT INTO sessions VALUES ('legacy-session', 'alessandro', ?, ?, ?, NULL, 'ua', '127.0.0.1', 'oauth')`,
    ).run(now, now + 86_400_000, now);
    db.prepare(`INSERT INTO access_tokens VALUES (?, 'legacy-session', 'alessandro', ?, NULL)`).run(
      sha256Hex(access),
      now + 3_600_000,
    );
    db.prepare(`INSERT INTO refresh_tokens VALUES (?, 'legacy-session', 'alessandro', 'fam', ?, NULL, NULL)`).run(
      sha256Hex(refresh),
      now + 86_400_000,
    );
    db.prepare(`INSERT INTO mcp_sessions VALUES ('legacy-mcp', 'alessandro', 'legacy-session', '2025-03-26', NULL, ?, ?, NULL)`).run(now, now);
    db.prepare(`INSERT INTO oauth_clients VALUES ('legacy-client', NULL, 'Claude', '["https://claude.ai/cb"]', ?)`).run(now);
    db.prepare(`INSERT INTO admin_sessions VALUES ('adm', 'admin', 'hash', ?, ?, NULL)`).run(now, now + 3_600_000);
    db.prepare(`INSERT INTO events (ts, user_id, type, action_class) VALUES (?, 'alessandro', 'auth.login', 'auth')`).run(now);
    db.close();
    before0 = snapshot(dbPath);

    new Store(dir).close();
    new Store(dir).close();
    env = await startTestEnv({ dir, github: { bootstrapAdmins: "octo-admin" } });
  });
  after(async () => {
    await env?.close();
  });

  it("keeps legacy rows untouched and adds the new tables", () => {
    const db = new DatabaseSync(join(dir, "gateway.db"));
    try {
      const tables = db
        .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name`)
        .all()
        .map((r) => String((r as { name: string }).name));
      assert.ok(tables.includes("github_identities"));
      assert.ok(tables.includes("github_seeded_logins"));
    } finally {
      db.close();
    }
    const now = snapshot(join(dir, "gateway.db"));
    assert.deepEqual(now["oauth_clients"], before0["oauth_clients"]);
    assert.deepEqual(now["refresh_tokens"], before0["refresh_tokens"]);
    assert.deepEqual(now["admin_sessions"], before0["admin_sessions"]);
    assert.deepEqual(now["mcp_sessions"], before0["mcp_sessions"]);
    assert.equal(env.gateway.store.getGithubIdentity("alessandro")?.userId, "alessandro");
  });

  it("still authenticates /mcp with the pre-upgrade access token", async () => {
    const res = await mcpInitialize(env, access);
    assert.equal(res.status, 200);
    const body = (await res.json()) as { result?: { serverInfo?: { name?: string } } };
    assert.equal(body.result?.serverInfo?.name, "Alessandro bot");
  });

  it("still rotates the pre-upgrade refresh token", async () => {
    const res = await fetch(`${env.url}/auth/refresh`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ refresh_token: refresh }),
    });
    assert.equal(res.status, 200);
  });
});
