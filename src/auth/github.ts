import { pkceS256, randomToken, safeEqualString, sha256Base64Url } from "../crypto.js";
import { GITHUB_LOGIN_RE } from "../config.js";
import type { GithubConfig } from "../types.js";
import { isObject } from "../util.js";

export const GITHUB_LOGIN_TTL_MS = 10 * 60 * 1000;
export const GITHUB_STATE_COOKIE = "agw_gh";
export const GITHUB_COOKIE_PATH = "/oauth/github";
export const GITHUB_CALLBACK_PATH = "/oauth/github/callback";
export const GITHUB_SCOPE = "read:user";
const MAX_PENDING_LOGINS = 1000;
const USER_AGENT = "anytype-mcp-gateway";

export type GithubLoginPurpose = "user" | "admin";

export type PendingGithubLogin = {
  verifier: string;
  next: string;
  purpose: GithubLoginPurpose;
  bindingHash: string;
  expiresAt: number;
};

export type GithubProfile = {
  id: string;
  login: string;
};

export class GithubLoginError extends Error {
  constructor(readonly reason: string) {
    super(`GitHub login failed: ${reason}`);
  }
}

/**
 * Pending GitHub logins keyed by a hash of the OAuth state. Each entry is
 * bound to a random value held in an HttpOnly cookie and can be taken once.
 */
export class GithubLoginStates {
  private readonly pending = new Map<string, PendingGithubLogin>();

  create(next: string, purpose: GithubLoginPurpose, now = Date.now()): {
    state: string;
    binding: string;
    challenge: string;
  } {
    this.purge(now);
    while (this.pending.size >= MAX_PENDING_LOGINS) {
      const oldest = this.pending.keys().next().value;
      if (oldest === undefined) {
        break;
      }
      this.pending.delete(oldest);
    }
    const state = randomToken();
    const binding = randomToken();
    const verifier = randomToken();
    this.pending.set(sha256Base64Url(state), {
      verifier,
      next,
      purpose,
      bindingHash: sha256Base64Url(binding),
      expiresAt: now + GITHUB_LOGIN_TTL_MS,
    });
    return { state, binding, challenge: pkceS256(verifier) };
  }

  take(state: string, binding: string | undefined, now = Date.now()): PendingGithubLogin {
    const key = sha256Base64Url(state);
    const entry = this.pending.get(key);
    if (!entry) {
      throw new GithubLoginError("unknown_state");
    }
    this.pending.delete(key);
    if (entry.expiresAt < now) {
      throw new GithubLoginError("expired_state");
    }
    if (!binding || !safeEqualString(sha256Base64Url(binding), entry.bindingHash)) {
      throw new GithubLoginError("state_binding_mismatch");
    }
    return entry;
  }

  private purge(now: number): void {
    for (const [key, entry] of this.pending) {
      if (entry.expiresAt < now) {
        this.pending.delete(key);
      }
    }
  }
}

export function githubCallbackUrl(publicBaseUrl: string): string {
  return `${publicBaseUrl}${GITHUB_CALLBACK_PATH}`;
}

export function githubAuthorizeUrl(
  github: GithubConfig,
  input: { state: string; challenge: string; redirectUri: string },
): string {
  const url = new URL(github.authorizeUrl);
  url.searchParams.set("client_id", github.clientId);
  url.searchParams.set("redirect_uri", input.redirectUri);
  url.searchParams.set("scope", GITHUB_SCOPE);
  url.searchParams.set("state", input.state);
  url.searchParams.set("code_challenge", input.challenge);
  url.searchParams.set("code_challenge_method", "S256");
  url.searchParams.set("allow_signup", "false");
  return url.toString();
}

/**
 * Exchanges the authorization code and reads the GitHub user. The GitHub
 * access token never leaves this function.
 */
export async function fetchGithubProfile(
  github: GithubConfig,
  input: { code: string; verifier: string; redirectUri: string },
): Promise<GithubProfile> {
  const tokenRes = await githubFetch(github, github.tokenUrl, {
    method: "POST",
    headers: { accept: "application/json", "content-type": "application/json" },
    body: JSON.stringify({
      client_id: github.clientId,
      client_secret: github.clientSecret,
      code: input.code,
      redirect_uri: input.redirectUri,
      code_verifier: input.verifier,
    }),
  });
  const tokenBody = await readJson(tokenRes, "token_response");
  const accessToken = isObject(tokenBody) ? tokenBody["access_token"] : undefined;
  if (!tokenRes.ok || typeof accessToken !== "string" || !accessToken) {
    throw new GithubLoginError("token_exchange_failed");
  }
  const userRes = await githubFetch(github, `${github.apiBaseUrl}/user`, {
    method: "GET",
    headers: {
      accept: "application/vnd.github+json",
      authorization: `Bearer ${accessToken}`,
    },
  });
  const user = await readJson(userRes, "user_response");
  if (!userRes.ok || !isObject(user)) {
    throw new GithubLoginError("user_fetch_failed");
  }
  const id = user["id"];
  const login = user["login"];
  if (
    !(typeof id === "number" && Number.isSafeInteger(id) && id > 0) ||
    typeof login !== "string" ||
    !GITHUB_LOGIN_RE.test(login)
  ) {
    throw new GithubLoginError("invalid_user_response");
  }
  return { id: String(id), login: login.toLowerCase() };
}

async function githubFetch(
  github: GithubConfig,
  url: string,
  init: { method: string; headers: Record<string, string>; body?: string },
): Promise<Response> {
  try {
    return await fetch(url, {
      ...init,
      headers: { ...init.headers, "user-agent": USER_AGENT },
      redirect: "error",
      signal: AbortSignal.timeout(github.timeoutMs),
    });
  } catch (err) {
    const name = (err as Error).name;
    throw new GithubLoginError(name === "TimeoutError" ? "github_timeout" : "github_unreachable");
  }
}

async function readJson(res: Response, what: string): Promise<unknown> {
  try {
    return await res.json();
  } catch {
    throw new GithubLoginError(`invalid_${what}`);
  }
}

/**
 * Accepts only same-origin relative destinations the gateway knows how to
 * continue after login: the dashboard, the login page, admin, or an OAuth
 * authorization request (validated again when it is replayed).
 */
export function sanitizeNext(next: string | null | undefined): string | null {
  if (!next) {
    return "/";
  }
  if (!next.startsWith("/") || next.startsWith("//") || next.includes("\\")) {
    return null;
  }
  let parsed: URL;
  try {
    parsed = new URL(next, "http://gateway.invalid");
  } catch {
    return null;
  }
  if (parsed.origin !== "http://gateway.invalid") {
    return null;
  }
  const path = parsed.pathname;
  if (path === "/authorize") {
    return `/authorize${parsed.search}`;
  }
  if (path === "/" || path === "/login" || path === "/admin" || path === "/admin/login") {
    return path;
  }
  return null;
}

export function purposeFor(next: string): GithubLoginPurpose {
  return next === "/admin" || next === "/admin/login" ? "admin" : "user";
}

/** CSRF token derived from the admin session secret, so it needs no extra storage. */
export function adminCsrfToken(adminSessionToken: string): string {
  return sha256Base64Url(`agw-admin-csrf:${adminSessionToken}`);
}

export function csrfMatches(adminSessionToken: string, presented: string | undefined): boolean {
  return Boolean(presented) && safeEqualString(adminCsrfToken(adminSessionToken), presented ?? "");
}
