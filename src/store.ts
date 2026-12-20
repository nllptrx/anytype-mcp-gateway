import { chmodSync, existsSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { randomId, sha256Hex } from "./crypto.js";
import type { AuthSession, AuthSessionKind } from "./types.js";
import { ensureDir } from "./util.js";

export type StoredRefresh = {
  tokenHash: string;
  sessionId: string;
  userId: string;
  familyId: string;
  expiresAt: number;
  revokedAt: number | null;
  replacedBy: string | null;
};

export type StoredAccess = {
  tokenHash: string;
  sessionId: string;
  userId: string;
  expiresAt: number;
  revokedAt: number | null;
};

export type McpSessionRow = {
  id: string;
  userId: string;
  authSessionId: string | null;
  protocolVersion: string | null;
  upstreamSessionId: string | null;
  createdAt: number;
  lastSeenAt: number;
  terminatedAt: number | null;
};

export type OauthCodeRow = {
  codeHash: string;
  userId: string;
  sessionId: string | null;
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  codeChallengeMethod: string;
  resource: string | null;
  scope: string | null;
  expiresAt: number;
  usedAt: number | null;
};

export type OauthClientRow = {
  clientId: string;
  clientSecretHash: string | null;
  clientName: string | null;
  redirectUris: string[];
  createdAt: number;
};

export type EventInsert = {
  ts: number;
  userId?: string | null;
  sessionId?: string | null;
  mcpSessionId?: string | null;
  type: string;
  actionClass: "read" | "write" | "auth" | "other";
  method?: string | null;
  toolName?: string | null;
  spaceId?: string | null;
  spaces?: string[] | null;
  status?: string | null;
  latencyMs?: number | null;
  ip?: string | null;
  detail?: string | null;
};

export type EventFilter = {
  userId?: string;
  from?: number;
  to?: number;
  type?: string;
  limit?: number;
};

export type GithubIdentity = {
  id: number;
  githubLogin: string;
  githubId: string | null;
  userId: string | null;
  enabled: boolean;
  isAdmin: boolean;
  createdAt: number;
  updatedAt: number;
  lastLoginAt: number | null;
};

export type GithubIdentityPatch = {
  userId?: string | null;
  enabled?: boolean;
  isAdmin?: boolean;
};

type SqlRow = Record<string, unknown>;

export class Store {
  readonly dbPath: string;
  private readonly db: DatabaseSync;

  constructor(dataDir: string) {
    this.dbPath = join(dataDir, "gateway.db");
    this.db = new DatabaseSync(this.dbPath);
    this.db.exec("PRAGMA journal_mode = WAL");
    this.db.exec("PRAGMA foreign_keys = ON");
    this.db.exec("PRAGMA busy_timeout = 5000");
    this.migrate();
    try {
      chmodSync(this.dbPath, 0o600);
    } catch {
      /* ignore chmod on some filesystems */
    }
  }

  static async open(dataDir: string): Promise<Store> {
    await ensureDir(dataDir, 0o700);
    const store = new Store(dataDir);
    if (existsSync(store.dbPath)) {
      try {
        chmodSync(store.dbPath, 0o600);
      } catch {
        /* ignore */
      }
    }
    return store;
  }

  close(): void {
    this.db.close();
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        last_seen_at INTEGER NOT NULL,
        revoked_at INTEGER,
        user_agent TEXT,
        ip TEXT,
        kind TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);

      CREATE TABLE IF NOT EXISTS access_tokens (
        token_hash TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        expires_at INTEGER NOT NULL,
        revoked_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_access_session ON access_tokens(session_id);

      CREATE TABLE IF NOT EXISTS refresh_tokens (
        token_hash TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        family_id TEXT NOT NULL,
        expires_at INTEGER NOT NULL,
        revoked_at INTEGER,
        replaced_by TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_refresh_family ON refresh_tokens(family_id);
      CREATE INDEX IF NOT EXISTS idx_refresh_session ON refresh_tokens(session_id);

      CREATE TABLE IF NOT EXISTS mcp_sessions (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        auth_session_id TEXT,
        protocol_version TEXT,
        upstream_session_id TEXT,
        created_at INTEGER NOT NULL,
        last_seen_at INTEGER NOT NULL,
        terminated_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_mcp_user ON mcp_sessions(user_id);

      CREATE TABLE IF NOT EXISTS oauth_codes (
        code_hash TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        session_id TEXT,
        client_id TEXT NOT NULL,
        redirect_uri TEXT NOT NULL,
        code_challenge TEXT NOT NULL,
        code_challenge_method TEXT NOT NULL,
        resource TEXT,
        scope TEXT,
        expires_at INTEGER NOT NULL,
        used_at INTEGER
      );

      CREATE TABLE IF NOT EXISTS oauth_clients (
        client_id TEXT PRIMARY KEY,
        client_secret_hash TEXT,
        client_name TEXT,
        redirect_uris TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS admin_sessions (
        id TEXT PRIMARY KEY,
        username TEXT NOT NULL,
        token_hash TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        revoked_at INTEGER
      );

      CREATE TABLE IF NOT EXISTS events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ts INTEGER NOT NULL,
        user_id TEXT,
        session_id TEXT,
        mcp_session_id TEXT,
        type TEXT NOT NULL,
        action_class TEXT NOT NULL,
        method TEXT,
        tool_name TEXT,
        space_id TEXT,
        spaces TEXT,
        status TEXT,
        latency_ms INTEGER,
        ip TEXT,
        detail TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_events_ts ON events(ts);
      CREATE INDEX IF NOT EXISTS idx_events_user ON events(user_id);
      CREATE INDEX IF NOT EXISTS idx_events_type ON events(type);

      CREATE TABLE IF NOT EXISTS github_identities (
        id INTEGER PRIMARY KEY,
        github_login TEXT NOT NULL UNIQUE COLLATE NOCASE,
        github_id TEXT UNIQUE,
        user_id TEXT,
        enabled INTEGER NOT NULL DEFAULT 1,
        is_admin INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        last_login_at INTEGER
      );

      CREATE TABLE IF NOT EXISTS github_seeded_logins (
        github_login TEXT PRIMARY KEY COLLATE NOCASE,
        seeded_at INTEGER NOT NULL
      );
    `);
  }

  /**
   * Boot-time seeding. With seedUsers, each config user key is offered once as
   * a GitHub login mapped to itself, so later admin edits (including deletes)
   * are never undone. Bootstrap admins are re-asserted as enabled admins on
   * every boot, and their GitHub id is pinned when one is configured.
   */
  seedGithubIdentities(input: {
    userIds: string[];
    seedUsers: boolean;
    bootstrapAdmins: string[];
    bootstrapAdminIds: Record<string, string>;
    isValidLogin: (login: string) => boolean;
  }): void {
    const now = Date.now();
    const { bootstrapAdmins, bootstrapAdminIds, isValidLogin } = input;
    const userByLogin = new Map(input.userIds.map((id) => [id.toLowerCase(), id]));
    this.transaction(() => {
      for (const [login, userId] of input.seedUsers ? userByLogin : new Map<string, string>()) {
        if (!isValidLogin(login)) {
          continue;
        }
        const seeded = this.db
          .prepare(`INSERT OR IGNORE INTO github_seeded_logins (github_login, seeded_at) VALUES (?, ?)`)
          .run(login, now);
        if (Number(seeded.changes) === 0) {
          continue;
        }
        this.db
          .prepare(
            `INSERT OR IGNORE INTO github_identities (github_login, user_id, enabled, is_admin, created_at, updated_at)
             VALUES (?, ?, 1, 0, ?, ?)`,
          )
          .run(login, userId, now, now);
      }
      for (const login of bootstrapAdmins) {
        this.db
          .prepare(
            `INSERT OR IGNORE INTO github_identities (github_login, user_id, enabled, is_admin, created_at, updated_at)
             VALUES (?, ?, 1, 1, ?, ?)`,
          )
          .run(login, userByLogin.get(login) ?? null, now, now);
        this.db
          .prepare(
            `UPDATE github_identities SET is_admin = 1, enabled = 1, updated_at = ?
             WHERE github_login = ? AND (is_admin = 0 OR enabled = 0)`,
          )
          .run(now, login);
        const pinnedId = bootstrapAdminIds[login];
        if (pinnedId) {
          const holder = this.getGithubIdentityByGithubId(pinnedId);
          if (holder && holder.githubLogin !== login) {
            throw new Error(
              `GITHUB_BOOTSTRAP_ADMINS pins GitHub id ${pinnedId} to "${login}", but it is already pinned to "${holder.githubLogin}"; remove or fix that identity in the admin UI, or correct the variable`,
            );
          }
          this.db
            .prepare(`UPDATE github_identities SET github_id = ?, updated_at = ? WHERE github_login = ? AND github_id IS NOT ?`)
            .run(pinnedId, now, login, pinnedId);
        }
        this.db
          .prepare(`INSERT OR IGNORE INTO github_seeded_logins (github_login, seeded_at) VALUES (?, ?)`)
          .run(login, now);
      }
    });
  }

  listGithubIdentities(): GithubIdentity[] {
    const rows = this.db
      .prepare(`SELECT * FROM github_identities ORDER BY github_login COLLATE NOCASE`)
      .all() as SqlRow[];
    return rows.map(mapGithubIdentity);
  }

  getGithubIdentity(login: string): GithubIdentity | null {
    const row = this.db
      .prepare(`SELECT * FROM github_identities WHERE github_login = ?`)
      .get(login.toLowerCase()) as SqlRow | undefined;
    return row ? mapGithubIdentity(row) : null;
  }

  getGithubIdentityByGithubId(githubId: string): GithubIdentity | null {
    const row = this.db
      .prepare(`SELECT * FROM github_identities WHERE github_id = ?`)
      .get(githubId) as SqlRow | undefined;
    return row ? mapGithubIdentity(row) : null;
  }

  /** Returns null when the login already exists. */
  insertGithubIdentity(input: {
    login: string;
    userId: string | null;
    enabled: boolean;
    isAdmin: boolean;
  }): GithubIdentity | null {
    const now = Date.now();
    const result = this.db
      .prepare(
        `INSERT OR IGNORE INTO github_identities (github_login, user_id, enabled, is_admin, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(input.login.toLowerCase(), input.userId, input.enabled ? 1 : 0, input.isAdmin ? 1 : 0, now, now);
    if (Number(result.changes) === 0) {
      return null;
    }
    this.db
      .prepare(`INSERT OR IGNORE INTO github_seeded_logins (github_login, seeded_at) VALUES (?, ?)`)
      .run(input.login.toLowerCase(), now);
    return this.getGithubIdentity(input.login);
  }

  updateGithubIdentity(login: string, patch: GithubIdentityPatch): GithubIdentity | null {
    const current = this.getGithubIdentity(login);
    if (!current) {
      return null;
    }
    this.db
      .prepare(
        `UPDATE github_identities SET user_id = ?, enabled = ?, is_admin = ?, updated_at = ? WHERE id = ?`,
      )
      .run(
        patch.userId !== undefined ? patch.userId : current.userId,
        (patch.enabled ?? current.enabled) ? 1 : 0,
        (patch.isAdmin ?? current.isAdmin) ? 1 : 0,
        Date.now(),
        current.id,
      );
    return this.getGithubIdentity(login);
  }

  deleteGithubIdentity(login: string): boolean {
    const result = this.db
      .prepare(`DELETE FROM github_identities WHERE github_login = ?`)
      .run(login.toLowerCase());
    return Number(result.changes) > 0;
  }

  countEnabledGithubAdmins(): number {
    const row = this.db
      .prepare(`SELECT COUNT(*) AS n FROM github_identities WHERE enabled = 1 AND is_admin = 1`)
      .get() as SqlRow;
    return Number(row["n"]);
  }

  /** Pins the GitHub numeric id on first login and stamps last_login_at. */
  recordGithubLogin(identityId: number, githubId: string): void {
    const now = Date.now();
    this.db
      .prepare(
        `UPDATE github_identities SET github_id = COALESCE(github_id, ?), last_login_at = ?, updated_at = ? WHERE id = ?`,
      )
      .run(githubId, now, now, identityId);
  }

  /**
   * Revokes every interactive session of a user (password, GitHub and OAuth
   * grants) with their tokens and MCP sessions. Static API token sessions are
   * kept: they come from config and would be recreated on the next request.
   */
  revokeUserSessions(userId: string): number {
    const rows = this.db
      .prepare(
        `SELECT id FROM sessions WHERE user_id = ? AND revoked_at IS NULL AND kind != 'api_token'`,
      )
      .all(userId) as SqlRow[];
    const now = Date.now();
    this.transaction(() => {
      for (const row of rows) {
        const id = String(row["id"]);
        this.revokeAuthSession(id);
        this.db
          .prepare(
            `UPDATE mcp_sessions SET terminated_at = ?, last_seen_at = ? WHERE auth_session_id = ? AND terminated_at IS NULL`,
          )
          .run(now, now, id);
      }
    });
    return rows.length;
  }

  revokeAdminSessionsByUsername(username: string): void {
    this.db
      .prepare(`UPDATE admin_sessions SET revoked_at = ? WHERE username = ? AND revoked_at IS NULL`)
      .run(Date.now(), username);
  }

  private transaction(fn: () => void): void {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      fn();
      this.db.exec("COMMIT");
    } catch (err) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        /* ignore */
      }
      throw err;
    }
  }

  createAuthSession(input: {
    userId: string;
    ttlMs: number;
    kind: AuthSessionKind;
    userAgent?: string | null;
    ip?: string | null;
  }): AuthSession {
    const id = randomId();
    const createdAt = Date.now();
    const expiresAt = createdAt + input.ttlMs;
    this.db
      .prepare(
        `INSERT INTO sessions (id, user_id, created_at, expires_at, last_seen_at, revoked_at, user_agent, ip, kind)
         VALUES (?, ?, ?, ?, ?, NULL, ?, ?, ?)`,
      )
      .run(
        id,
        input.userId,
        createdAt,
        expiresAt,
        createdAt,
        input.userAgent ?? null,
        input.ip ?? null,
        input.kind,
      );
    return {
      id,
      userId: input.userId,
      createdAt,
      expiresAt,
      lastSeenAt: createdAt,
      revokedAt: null,
      userAgent: input.userAgent ?? null,
      ip: input.ip ?? null,
      kind: input.kind,
    };
  }

  getAuthSession(id: string): AuthSession | null {
    const row = this.db
      .prepare(`SELECT * FROM sessions WHERE id = ?`)
      .get(id) as SqlRow | undefined;
    return row ? mapSession(row) : null;
  }

  listAuthSessions(userId: string): AuthSession[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM sessions WHERE user_id = ? AND revoked_at IS NULL ORDER BY created_at DESC`,
      )
      .all(userId) as SqlRow[];
    return rows.map(mapSession);
  }

  touchAuthSession(id: string, expiresAt?: number): void {
    if (expiresAt) {
      this.db
        .prepare(
          `UPDATE sessions SET last_seen_at = ?, expires_at = ? WHERE id = ? AND revoked_at IS NULL`,
        )
        .run(Date.now(), expiresAt, id);
      return;
    }
    this.db
      .prepare(`UPDATE sessions SET last_seen_at = ? WHERE id = ? AND revoked_at IS NULL`)
      .run(Date.now(), id);
  }

  revokeAuthSession(id: string): void {
    const ts = Date.now();
    this.db.prepare(`UPDATE sessions SET revoked_at = ? WHERE id = ?`).run(ts, id);
    this.db
      .prepare(`UPDATE access_tokens SET revoked_at = ? WHERE session_id = ?`)
      .run(ts, id);
    this.db
      .prepare(`UPDATE refresh_tokens SET revoked_at = ? WHERE session_id = ?`)
      .run(ts, id);
  }

  putAccessToken(input: {
    token: string;
    sessionId: string;
    userId: string;
    expiresAt: number;
  }): void {
    this.db
      .prepare(
        `INSERT INTO access_tokens (token_hash, session_id, user_id, expires_at, revoked_at)
         VALUES (?, ?, ?, ?, NULL)`,
      )
      .run(sha256Hex(input.token), input.sessionId, input.userId, input.expiresAt);
  }

  getAccessToken(token: string): StoredAccess | null {
    const row = this.db
      .prepare(`SELECT * FROM access_tokens WHERE token_hash = ?`)
      .get(sha256Hex(token)) as SqlRow | undefined;
    if (!row) {
      return null;
    }
    return {
      tokenHash: String(row["token_hash"]),
      sessionId: String(row["session_id"]),
      userId: String(row["user_id"]),
      expiresAt: Number(row["expires_at"]),
      revokedAt: row["revoked_at"] == null ? null : Number(row["revoked_at"]),
    };
  }

  putRefreshToken(input: {
    token: string;
    sessionId: string;
    userId: string;
    familyId: string;
    expiresAt: number;
  }): void {
    this.db
      .prepare(
        `INSERT INTO refresh_tokens (token_hash, session_id, user_id, family_id, expires_at, revoked_at, replaced_by)
         VALUES (?, ?, ?, ?, ?, NULL, NULL)`,
      )
      .run(
        sha256Hex(input.token),
        input.sessionId,
        input.userId,
        input.familyId,
        input.expiresAt,
      );
  }

  getRefreshToken(token: string): StoredRefresh | null {
    const row = this.db
      .prepare(`SELECT * FROM refresh_tokens WHERE token_hash = ?`)
      .get(sha256Hex(token)) as SqlRow | undefined;
    if (!row) {
      return null;
    }
    return mapRefresh(row);
  }

  rotateRefreshToken(input: {
    oldToken: string;
    newToken: string;
    expiresAt: number;
  }): StoredRefresh | "reuse" | null {
    const oldHash = sha256Hex(input.oldToken);
    const existing = this.db
      .prepare(`SELECT * FROM refresh_tokens WHERE token_hash = ?`)
      .get(oldHash) as SqlRow | undefined;
    if (!existing) {
      return null;
    }
    const row = mapRefresh(existing);
    if (row.revokedAt != null) {
      this.revokeRefreshFamily(row.familyId);
      return "reuse";
    }
    if (row.expiresAt < Date.now()) {
      this.db
        .prepare(`UPDATE refresh_tokens SET revoked_at = ? WHERE token_hash = ?`)
        .run(Date.now(), oldHash);
      return null;
    }
    const newHash = sha256Hex(input.newToken);
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db
        .prepare(
          `UPDATE refresh_tokens SET revoked_at = ?, replaced_by = ? WHERE token_hash = ?`,
        )
        .run(Date.now(), newHash, oldHash);
      this.db
        .prepare(
          `INSERT INTO refresh_tokens (token_hash, session_id, user_id, family_id, expires_at, revoked_at, replaced_by)
           VALUES (?, ?, ?, ?, ?, NULL, NULL)`,
        )
        .run(newHash, row.sessionId, row.userId, row.familyId, input.expiresAt);
      this.db.exec("COMMIT");
    } catch (err) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        /* ignore */
      }
      throw err;
    }
    return {
      ...row,
      tokenHash: newHash,
      expiresAt: input.expiresAt,
      revokedAt: null,
      replacedBy: null,
    };
  }

  revokeRefreshFamily(familyId: string): void {
    this.db
      .prepare(`UPDATE refresh_tokens SET revoked_at = ? WHERE family_id = ?`)
      .run(Date.now(), familyId);
    const sessions = this.db
      .prepare(`SELECT DISTINCT session_id FROM refresh_tokens WHERE family_id = ?`)
      .all(familyId) as SqlRow[];
    for (const s of sessions) {
      this.revokeAuthSession(String(s["session_id"]));
    }
  }

  createMcpSession(input: {
    userId: string;
    authSessionId: string | null;
    protocolVersion: string | null;
  }): McpSessionRow {
    const id = randomId(24);
    const ts = Date.now();
    this.db
      .prepare(
        `INSERT INTO mcp_sessions (id, user_id, auth_session_id, protocol_version, upstream_session_id, created_at, last_seen_at, terminated_at)
         VALUES (?, ?, ?, ?, NULL, ?, ?, NULL)`,
      )
      .run(id, input.userId, input.authSessionId, input.protocolVersion, ts, ts);
    return {
      id,
      userId: input.userId,
      authSessionId: input.authSessionId,
      protocolVersion: input.protocolVersion,
      upstreamSessionId: null,
      createdAt: ts,
      lastSeenAt: ts,
      terminatedAt: null,
    };
  }

  getMcpSession(id: string): McpSessionRow | null {
    const row = this.db
      .prepare(`SELECT * FROM mcp_sessions WHERE id = ?`)
      .get(id) as SqlRow | undefined;
    return row ? mapMcp(row) : null;
  }

  updateMcpSession(
    id: string,
    patch: {
      upstreamSessionId?: string | null;
      protocolVersion?: string | null;
      lastSeenAt?: number;
    },
  ): void {
    const current = this.getMcpSession(id);
    if (!current) {
      return;
    }
    this.db
      .prepare(
        `UPDATE mcp_sessions SET upstream_session_id = ?, protocol_version = ?, last_seen_at = ? WHERE id = ?`,
      )
      .run(
        patch.upstreamSessionId !== undefined
          ? patch.upstreamSessionId
          : current.upstreamSessionId,
        patch.protocolVersion !== undefined
          ? patch.protocolVersion
          : current.protocolVersion,
        patch.lastSeenAt ?? Date.now(),
        id,
      );
  }

  terminateMcpSession(id: string): void {
    this.db
      .prepare(`UPDATE mcp_sessions SET terminated_at = ?, last_seen_at = ? WHERE id = ?`)
      .run(Date.now(), Date.now(), id);
  }

  putOauthCode(input: {
    code: string;
    userId: string;
    sessionId: string | null;
    clientId: string;
    redirectUri: string;
    codeChallenge: string;
    codeChallengeMethod: string;
    resource: string | null;
    scope: string | null;
    expiresAt: number;
  }): void {
    this.db
      .prepare(
        `INSERT INTO oauth_codes (code_hash, user_id, session_id, client_id, redirect_uri, code_challenge, code_challenge_method, resource, scope, expires_at, used_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
      )
      .run(
        sha256Hex(input.code),
        input.userId,
        input.sessionId,
        input.clientId,
        input.redirectUri,
        input.codeChallenge,
        input.codeChallengeMethod,
        input.resource,
        input.scope,
        input.expiresAt,
      );
  }

  consumeOauthCode(code: string): OauthCodeRow | null {
    const hash = sha256Hex(code);
    const row = this.db
      .prepare(`SELECT * FROM oauth_codes WHERE code_hash = ?`)
      .get(hash) as SqlRow | undefined;
    if (!row) {
      return null;
    }
    const mapped = mapCode(row);
    if (mapped.usedAt != null || mapped.expiresAt < Date.now()) {
      return null;
    }
    this.db
      .prepare(`UPDATE oauth_codes SET used_at = ? WHERE code_hash = ?`)
      .run(Date.now(), hash);
    return mapped;
  }

  putOauthClient(input: {
    clientId: string;
    clientSecretHash: string | null;
    clientName: string | null;
    redirectUris: string[];
  }): void {
    this.db
      .prepare(
        `INSERT OR REPLACE INTO oauth_clients (client_id, client_secret_hash, client_name, redirect_uris, created_at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(
        input.clientId,
        input.clientSecretHash,
        input.clientName,
        JSON.stringify(input.redirectUris),
        Date.now(),
      );
  }

  getOauthClient(clientId: string): OauthClientRow | null {
    const row = this.db
      .prepare(`SELECT * FROM oauth_clients WHERE client_id = ?`)
      .get(clientId) as SqlRow | undefined;
    if (!row) {
      return null;
    }
    let redirectUris: string[] = [];
    try {
      const parsed = JSON.parse(String(row["redirect_uris"]));
      if (Array.isArray(parsed)) {
        redirectUris = parsed.filter((x): x is string => typeof x === "string");
      }
    } catch {
      redirectUris = [];
    }
    return {
      clientId: String(row["client_id"]),
      clientSecretHash:
        row["client_secret_hash"] == null ? null : String(row["client_secret_hash"]),
      clientName: row["client_name"] == null ? null : String(row["client_name"]),
      redirectUris,
      createdAt: Number(row["created_at"]),
    };
  }

  createAdminSession(input: {
    username: string;
    token: string;
    ttlMs: number;
  }): { id: string; expiresAt: number } {
    const id = randomId();
    const createdAt = Date.now();
    const expiresAt = createdAt + input.ttlMs;
    this.db
      .prepare(
        `INSERT INTO admin_sessions (id, username, token_hash, created_at, expires_at, revoked_at)
         VALUES (?, ?, ?, ?, ?, NULL)`,
      )
      .run(id, input.username, sha256Hex(input.token), createdAt, expiresAt);
    return { id, expiresAt };
  }

  getAdminSessionByToken(token: string): {
    id: string;
    username: string;
    expiresAt: number;
    revokedAt: number | null;
  } | null {
    const row = this.db
      .prepare(`SELECT * FROM admin_sessions WHERE token_hash = ?`)
      .get(sha256Hex(token)) as SqlRow | undefined;
    if (!row) {
      return null;
    }
    return {
      id: String(row["id"]),
      username: String(row["username"]),
      expiresAt: Number(row["expires_at"]),
      revokedAt: row["revoked_at"] == null ? null : Number(row["revoked_at"]),
    };
  }

  revokeAdminSession(id: string): void {
    this.db
      .prepare(`UPDATE admin_sessions SET revoked_at = ? WHERE id = ?`)
      .run(Date.now(), id);
  }

  insertEvent(event: EventInsert): number {
    const result = this.db
      .prepare(
        `INSERT INTO events (ts, user_id, session_id, mcp_session_id, type, action_class, method, tool_name, space_id, spaces, status, latency_ms, ip, detail)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        event.ts,
        event.userId ?? null,
        event.sessionId ?? null,
        event.mcpSessionId ?? null,
        event.type,
        event.actionClass,
        event.method ?? null,
        event.toolName ?? null,
        event.spaceId ?? null,
        event.spaces ? JSON.stringify(event.spaces) : null,
        event.status ?? null,
        event.latencyMs ?? null,
        event.ip ?? null,
        event.detail ?? null,
      );
    return Number(result.lastInsertRowid);
  }

  queryEvents(filter: EventFilter): Array<SqlRow> {
    const where: string[] = [];
    const args: unknown[] = [];
    if (filter.userId) {
      where.push("user_id = ?");
      args.push(filter.userId);
    }
    if (filter.from != null) {
      where.push("ts >= ?");
      args.push(filter.from);
    }
    if (filter.to != null) {
      where.push("ts <= ?");
      args.push(filter.to);
    }
    if (filter.type) {
      where.push("type = ?");
      args.push(filter.type);
    }
    const sql = `SELECT * FROM events ${where.length ? "WHERE " + where.join(" AND ") : ""} ORDER BY ts DESC LIMIT ?`;
    args.push(Math.min(filter.limit ?? 200, 1000));
    return this.db.prepare(sql).all(...args) as SqlRow[];
  }

  sweepExpired(now = Date.now()): void {
    this.db
      .prepare(
        `UPDATE access_tokens SET revoked_at = ? WHERE revoked_at IS NULL AND expires_at < ?`,
      )
      .run(now, now);
    this.db
      .prepare(
        `UPDATE refresh_tokens SET revoked_at = ? WHERE revoked_at IS NULL AND expires_at < ?`,
      )
      .run(now, now);
    this.db
      .prepare(
        `UPDATE sessions SET revoked_at = ? WHERE revoked_at IS NULL AND expires_at < ?`,
      )
      .run(now, now);
    this.db
      .prepare(
        `UPDATE mcp_sessions SET terminated_at = ? WHERE terminated_at IS NULL AND last_seen_at < ?`,
      )
      .run(now, now - 1000 * 60 * 60 * 24 * 7);
    this.db
      .prepare(
        `UPDATE admin_sessions SET revoked_at = ? WHERE revoked_at IS NULL AND expires_at < ?`,
      )
      .run(now, now);
  }
}

function mapSession(row: SqlRow): AuthSession {
  return {
    id: String(row["id"]),
    userId: String(row["user_id"]),
    createdAt: Number(row["created_at"]),
    expiresAt: Number(row["expires_at"]),
    lastSeenAt: Number(row["last_seen_at"]),
    revokedAt: row["revoked_at"] == null ? null : Number(row["revoked_at"]),
    userAgent: row["user_agent"] == null ? null : String(row["user_agent"]),
    ip: row["ip"] == null ? null : String(row["ip"]),
    kind: String(row["kind"]) as AuthSessionKind,
  };
}

function mapGithubIdentity(row: SqlRow): GithubIdentity {
  return {
    id: Number(row["id"]),
    githubLogin: String(row["github_login"]),
    githubId: row["github_id"] == null ? null : String(row["github_id"]),
    userId: row["user_id"] == null ? null : String(row["user_id"]),
    enabled: Number(row["enabled"]) === 1,
    isAdmin: Number(row["is_admin"]) === 1,
    createdAt: Number(row["created_at"]),
    updatedAt: Number(row["updated_at"]),
    lastLoginAt: row["last_login_at"] == null ? null : Number(row["last_login_at"]),
  };
}

function mapRefresh(row: SqlRow): StoredRefresh {
  return {
    tokenHash: String(row["token_hash"]),
    sessionId: String(row["session_id"]),
    userId: String(row["user_id"]),
    familyId: String(row["family_id"]),
    expiresAt: Number(row["expires_at"]),
    revokedAt: row["revoked_at"] == null ? null : Number(row["revoked_at"]),
    replacedBy: row["replaced_by"] == null ? null : String(row["replaced_by"]),
  };
}

function mapMcp(row: SqlRow): McpSessionRow {
  return {
    id: String(row["id"]),
    userId: String(row["user_id"]),
    authSessionId: row["auth_session_id"] == null ? null : String(row["auth_session_id"]),
    protocolVersion:
      row["protocol_version"] == null ? null : String(row["protocol_version"]),
    upstreamSessionId:
      row["upstream_session_id"] == null ? null : String(row["upstream_session_id"]),
    createdAt: Number(row["created_at"]),
    lastSeenAt: Number(row["last_seen_at"]),
    terminatedAt: row["terminated_at"] == null ? null : Number(row["terminated_at"]),
  };
}

function mapCode(row: SqlRow): OauthCodeRow {
  return {
    codeHash: String(row["code_hash"]),
    userId: String(row["user_id"]),
    sessionId: row["session_id"] == null ? null : String(row["session_id"]),
    clientId: String(row["client_id"]),
    redirectUri: String(row["redirect_uri"]),
    codeChallenge: String(row["code_challenge"]),
    codeChallengeMethod: String(row["code_challenge_method"]),
    resource: row["resource"] == null ? null : String(row["resource"]),
    scope: row["scope"] == null ? null : String(row["scope"]),
    expiresAt: Number(row["expires_at"]),
    usedAt: row["used_at"] == null ? null : Number(row["used_at"]),
  };
}
