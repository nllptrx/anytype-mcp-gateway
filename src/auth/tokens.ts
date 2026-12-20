import { randomId, randomToken, verifyApiToken, verifyPassword } from "../crypto.js";
import type { Store } from "../store.js";
import type { AppConfig, IssuedTokens } from "../types.js";

const DUMMY_HASH =
  "scrypt$16384$8$1$32$00000000000000000000000000000000$0000000000000000000000000000000000000000000000000000000000000000";

export type Principal = {
  userId: string;
  sessionId: string;
  kind: "login" | "oauth" | "api_token";
  via: "bearer" | "cookie";
};

export async function authenticateUserPassword(
  config: AppConfig,
  username: string,
  password: string,
): Promise<boolean> {
  const user = config.users[username];
  if (!user || !user.passwordHash) {
    await verifyPassword(password, DUMMY_HASH);
    return false;
  }
  return verifyPassword(password, user.passwordHash);
}

export async function authenticateAdminPassword(
  config: AppConfig,
  username: string,
  password: string,
): Promise<boolean> {
  if (username !== config.admin.username) {
    await verifyPassword(password, DUMMY_HASH);
    return false;
  }
  return verifyPassword(password, config.admin.passwordHash);
}

export function matchStaticApiToken(
  config: AppConfig,
  token: string,
): string | null {
  for (const [userId, user] of Object.entries(config.users)) {
    for (const encoded of user.apiTokenHashes ?? []) {
      if (verifyApiToken(token, encoded)) {
        return userId;
      }
    }
  }
  return null;
}

export function issueSessionTokens(
  store: Store,
  config: AppConfig,
  input: {
    userId: string;
    kind: "login" | "oauth" | "api_token";
    userAgent?: string | null;
    ip?: string | null;
    familyId?: string;
    sessionId?: string;
  },
): IssuedTokens {
  const ttlMs = config.refreshTokenTtlSeconds * 1000;
  const session = input.sessionId
    ? store.getAuthSession(input.sessionId)
    : store.createAuthSession({
        userId: input.userId,
        ttlMs,
        kind: input.kind,
        userAgent: input.userAgent,
        ip: input.ip,
      });
  if (!session || session.revokedAt != null) {
    throw new Error("failed to create session");
  }
  const accessToken = randomToken();
  const refreshToken = randomToken();
  store.putAccessToken({
    token: accessToken,
    sessionId: session.id,
    userId: input.userId,
    expiresAt: Date.now() + config.accessTokenTtlSeconds * 1000,
  });
  store.putRefreshToken({
    token: refreshToken,
    sessionId: session.id,
    userId: input.userId,
    familyId: input.familyId ?? randomId(16),
    expiresAt: Date.now() + ttlMs,
  });
  store.touchAuthSession(session.id, Date.now() + ttlMs);
  return {
    accessToken,
    refreshToken,
    expiresIn: config.accessTokenTtlSeconds,
    tokenType: "Bearer",
    sessionId: session.id,
  };
}

export function refreshSessionTokens(
  store: Store,
  config: AppConfig,
  refreshToken: string,
): IssuedTokens | { error: "invalid" | "reuse" } {
  const newRefresh = randomToken();
  const rotated = store.rotateRefreshToken({
    oldToken: refreshToken,
    newToken: newRefresh,
    expiresAt: Date.now() + config.refreshTokenTtlSeconds * 1000,
  });
  if (rotated === "reuse") {
    return { error: "reuse" };
  }
  if (!rotated) {
    return { error: "invalid" };
  }
  const session = store.getAuthSession(rotated.sessionId);
  if (!session || session.revokedAt != null) {
    return { error: "invalid" };
  }
  const accessToken = randomToken();
  store.putAccessToken({
    token: accessToken,
    sessionId: session.id,
    userId: session.userId,
    expiresAt: Date.now() + config.accessTokenTtlSeconds * 1000,
  });
  store.touchAuthSession(
    session.id,
    Date.now() + config.refreshTokenTtlSeconds * 1000,
  );
  return {
    accessToken,
    refreshToken: newRefresh,
    expiresIn: config.accessTokenTtlSeconds,
    tokenType: "Bearer",
    sessionId: session.id,
  };
}

export function resolveBearer(
  store: Store,
  config: AppConfig,
  token: string,
): Principal | "expired" | "invalid" {
  const staticUser = matchStaticApiToken(config, token);
  if (staticUser) {
    let session = store.listAuthSessions(staticUser).find((s) => s.kind === "api_token");
    if (!session) {
      session = store.createAuthSession({
        userId: staticUser,
        ttlMs: 1000 * 60 * 60 * 24 * 365 * 10,
        kind: "api_token",
      });
    }
    return {
      userId: staticUser,
      sessionId: session.id,
      kind: "api_token",
      via: "bearer",
    };
  }
  const access = store.getAccessToken(token);
  if (!access) {
    return "invalid";
  }
  if (access.revokedAt != null) {
    return "invalid";
  }
  if (access.expiresAt < Date.now()) {
    return "expired";
  }
  const session = store.getAuthSession(access.sessionId);
  if (!session || session.revokedAt != null) {
    return "invalid";
  }
  store.touchAuthSession(session.id);
  return {
    userId: access.userId,
    sessionId: session.id,
    kind: session.kind,
    via: "bearer",
  };
}
