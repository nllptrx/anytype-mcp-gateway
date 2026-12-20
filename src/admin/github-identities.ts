import { GITHUB_LOGIN_RE } from "../config.js";
import type { GithubIdentity, GithubIdentityPatch, Store } from "../store.js";
import type { AppConfig } from "../types.js";

export class IdentityError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export type IdentityChange = {
  before: GithubIdentity | null;
  after: GithubIdentity | null;
  /** Mapped account whose interactive sessions must be revoked, if any. */
  revokeUserId: string | null;
  /** True when this identity loses admin access. */
  revokeAdmin: boolean;
};

export type SerializedIdentity = {
  login: string;
  userId: string | null;
  displayName: string | null;
  enabled: boolean;
  isAdmin: boolean;
  bootstrap: boolean;
  githubIdPinned: boolean;
  createdAt: number;
  updatedAt: number;
  lastLoginAt: number | null;
};

export function isBootstrapAdmin(config: AppConfig, login: string): boolean {
  return config.github?.bootstrapAdmins.includes(login.toLowerCase()) ?? false;
}

export function serializeIdentity(config: AppConfig, identity: GithubIdentity): SerializedIdentity {
  const user = identity.userId ? config.users[identity.userId] : undefined;
  return {
    login: identity.githubLogin,
    userId: identity.userId,
    displayName: user ? (user.displayName ?? identity.userId) : null,
    enabled: identity.enabled,
    isAdmin: identity.isAdmin,
    bootstrap: isBootstrapAdmin(config, identity.githubLogin),
    githubIdPinned: identity.githubId !== null,
    createdAt: identity.createdAt,
    updatedAt: identity.updatedAt,
    lastLoginAt: identity.lastLoginAt,
  };
}

export function accountChoices(config: AppConfig): Array<{ id: string; displayName: string }> {
  return Object.entries(config.users).map(([id, user]) => ({
    id,
    displayName: user.displayName ?? id,
  }));
}

export function createIdentity(
  store: Store,
  config: AppConfig,
  body: Record<string, unknown>,
): IdentityChange {
  const login = parseLogin(body["login"]);
  const patch = parsePatch(config, body);
  const created = store.insertGithubIdentity({
    login,
    userId: patch.userId ?? null,
    enabled: patch.enabled ?? true,
    isAdmin: patch.isAdmin ?? false,
  });
  if (!created) {
    throw new IdentityError(409, "identity_exists", `L'utente GitHub "${login}" è già presente.`);
  }
  return { before: null, after: created, revokeUserId: null, revokeAdmin: false };
}

export function updateIdentity(
  store: Store,
  config: AppConfig,
  rawLogin: string,
  body: Record<string, unknown>,
): IdentityChange {
  const before = requireIdentity(store, rawLogin);
  const patch = parsePatch(config, body);
  const willBeAdmin = (patch.isAdmin ?? before.isAdmin) && (patch.enabled ?? before.enabled);
  if (isBootstrapAdmin(config, before.githubLogin) && !willBeAdmin) {
    throw new IdentityError(
      409,
      "bootstrap_admin",
      "Gli admin di bootstrap (GITHUB_BOOTSTRAP_ADMINS) non possono essere disattivati né perdere il ruolo admin.",
    );
  }
  assertKeepsAnAdmin(store, before, willBeAdmin);
  const after = store.updateGithubIdentity(before.githubLogin, patch);
  const mappingChanged = patch.userId !== undefined && patch.userId !== before.userId;
  const disabled = before.enabled && patch.enabled === false;
  return {
    before,
    after,
    revokeUserId: before.userId && (mappingChanged || disabled) ? before.userId : null,
    revokeAdmin: before.isAdmin && before.enabled && !willBeAdmin,
  };
}

export function deleteIdentity(store: Store, config: AppConfig, rawLogin: string): IdentityChange {
  const before = requireIdentity(store, rawLogin);
  if (isBootstrapAdmin(config, before.githubLogin)) {
    throw new IdentityError(
      409,
      "bootstrap_admin",
      "Gli admin di bootstrap (GITHUB_BOOTSTRAP_ADMINS) non possono essere rimossi.",
    );
  }
  assertKeepsAnAdmin(store, before, false);
  store.deleteGithubIdentity(before.githubLogin);
  return {
    before,
    after: null,
    revokeUserId: before.userId,
    revokeAdmin: before.isAdmin && before.enabled,
  };
}

function assertKeepsAnAdmin(store: Store, before: GithubIdentity, willBeAdmin: boolean): void {
  if (before.isAdmin && before.enabled && !willBeAdmin && store.countEnabledGithubAdmins() <= 1) {
    throw new IdentityError(409, "last_admin", "Serve almeno un admin GitHub attivo.");
  }
}

function requireIdentity(store: Store, rawLogin: string): GithubIdentity {
  const login = parseLogin(rawLogin);
  const identity = store.getGithubIdentity(login);
  if (!identity) {
    throw new IdentityError(404, "identity_not_found", `Utente GitHub "${login}" non trovato.`);
  }
  return identity;
}

function parseLogin(value: unknown): string {
  if (typeof value !== "string" || !GITHUB_LOGIN_RE.test(value.trim())) {
    throw new IdentityError(
      400,
      "invalid_login",
      "Login GitHub non valido: solo lettere, numeri e trattini singoli, massimo 39 caratteri.",
    );
  }
  return value.trim().toLowerCase();
}

function parsePatch(config: AppConfig, body: Record<string, unknown>): GithubIdentityPatch {
  const patch: GithubIdentityPatch = {};
  if ("userId" in body) {
    const userId = body["userId"];
    if (userId === null || userId === "") {
      patch.userId = null;
    } else if (typeof userId === "string" && Object.hasOwn(config.users, userId)) {
      patch.userId = userId;
    } else {
      throw new IdentityError(400, "unknown_account", "L'account indicato non esiste in config.users.");
    }
  }
  for (const key of ["enabled", "isAdmin"] as const) {
    if (key in body) {
      const value = body[key];
      if (typeof value !== "boolean") {
        throw new IdentityError(400, "invalid_request", `Il campo ${key} deve essere true o false.`);
      }
      patch[key] = value;
    }
  }
  return patch;
}
