<p align="center">
  <img src="assets/logo.svg" width="96" height="96" alt="MCP Gateway mark">
</p>

# Anytype MCP Gateway

Self-hosted **multi-user MCP (Model Context Protocol) Streamable HTTP gateway** for isolated Anytype backends.

One public endpoint (`/mcp`) sits behind Cloudflare Tunnel. Each person (for example Alessandro and Valentina) signs in, receives a session-bound Bearer token, and is routed only to **their** `anytype-cli` / `anytype-mcp` instance (ports `31012` / `31013` in the example compose file).

This is a Docker/Linux home-server project. It is not a hosted web app.

## Architecture

```mermaid
flowchart LR
  Client["MCP client / browser"] -->|HTTPS + Bearer| Tunnel["Cloudflare Tunnel"]
  Tunnel --> GW["MCP Gateway :8080"]
  GW -->|auth + session| Data["SQLite + audit.jsonl\n/data"]
  GW -->|user A| MCPA["anytype-mcp Alessandro"]
  GW -->|user B| MCPB["anytype-mcp Valentina"]
  MCPA --> APIA["anytype-cli :31012"]
  MCPB --> APIB["anytype-cli :31013"]
  GW -->|spaceControl HTTP| HA["space-helper A :8787\ninternal only"]
  GW -->|spaceControl HTTP| HB["space-helper B :8787\ninternal only"]
  HA -->|execFile anytype| APIA
  HB -->|execFile anytype| APIB
```

The gateway **never** mounts `/var/run/docker.sock` and never shells out to `anytype`. Space join/leave is delegated to a tiny per-user helper on the private Docker network.

## MCP spec compliance

Implements [Streamable HTTP](https://modelcontextprotocol.io/specification/latest/basic/transports) and [Authorization](https://modelcontextprotocol.io/specification/latest/basic/authorization):

| Piece | Behaviour |
| --- | --- |
| `POST /mcp` | JSON-RPC 2.0 requests/notifications. Responds `application/json` or `text/event-stream`. |
| `GET /mcp` | SSE stream (or `405` if `Accept` has no `text/event-stream`). |
| `DELETE /mcp` | Explicit MCP session termination. |
| `Mcp-Session-Id` | Cryptographic id bound to the authenticated user. Cross-user use → `403`. |
| `MCP-Protocol-Version` | Negotiated / validated (`2025-11-25`, `2025-03-26`, `2024-11-05`). Missing header defaults to `2025-03-26`. |
| `Origin` | Present + not allowed → `403` (DNS-rebinding protection). |
| Bearer | `Authorization: Bearer` required on `/mcp`. Missing/invalid/expired → `401` + `WWW-Authenticate: Bearer resource_metadata="..."`. |
| RFC 9728 | `GET /.well-known/oauth-protected-resource` (`resource_name` defaults to `Anytype MCP`; override with `resourceName` in config) |
| RFC 8414 | `GET /.well-known/oauth-authorization-server` |
| OAuth 2.1 | Authorization Code + PKCE S256 (`/authorize`, `/token` with `authorization_code` and `refresh_token`). Optional DCR at `POST /register`. |
| Protected spaces | `users[].spaceControl.protectedSpaceIds` are never forwarded on `/mcp` (JSON-RPC `tools/call` / `resources/read` that reference those ids return an MCP error). `API-list-spaces` JSON and SSE responses drop those entries. The dashboard marks them Personal / Protected and `/api/spaces` leave returns `400`. |
| Gateway space tools | When `spaceControl` is configured, `/mcp` `tools/list` advertises `API-join-space` and `API-leave-space`. Calls are handled by the gateway (same helper as `/api/spaces`) and never forwarded upstream. Leave refuses protected personal spaces. |

Backends:

- `type: "http"` — reverse-proxy Streamable HTTP to an upstream `/mcp` (optional upstream `authorization`).
- `type: "stdio"` — spawn a per-session command (for example `@anyproto/anytype-mcp`) and bridge newline-delimited JSON-RPC.

## Quickstart

```bash
cp config.example.json config.json
npm install
npm run hash-password -- 'choose-a-strong-password'
# paste the scrypt$... hash into config.json (admin + each user)

npm run hash-password -- --token
# optional static API token for headless MCP clients (users.<id>.apiTokenHashes)

mkdir -p data
export GATEWAY_CONFIG_PATH=./config.json
npm run dev
```

- Health: `GET /health` → `{ "status": "ok" }`
- Login UI: `GET /login`
- Admin UI: `GET /admin/login` (separate credentials, or GitHub admins — see [Login with GitHub](#login-with-github-optional))
- MCP: `POST https://your-host/mcp` with `Authorization: Bearer <access_token>`

Docker:

```bash
cp config.example.json config.json   # fill hashes + helper tokens
cp docker-compose.example.yml docker-compose.yml
docker compose build
docker compose up -d
```

Set `dataDir` / `auditLogPath` to `/data` when running in the sample image (volume `gateway-data`).

## Authentication & sessions

| Endpoint | Purpose |
| --- | --- |
| `GET/POST /login` | HTML login. Shows a one-time access token, refresh token, expiry, session dashboard. |
| `POST /auth/login` | JSON: `{ access_token, refresh_token, expires_in, token_type: "Bearer", session_id }` |
| `POST /auth/refresh` | Rotates the refresh token. Reuse of a spent refresh token revokes the whole session family. |
| `GET /auth/sessions` | List the caller's sessions. |
| `DELETE /auth/sessions/:id` | Revoke one session. |
| `POST /auth/logout` | Revoke the current session. |

Passwords are **scrypt**-hashed in config. Sessions live in SQLite (`/data/gateway.db`, mode `0600`) so they survive restarts.

Optional long-lived API tokens are stored as `sha256$...` hashes in `users.<id>.apiTokenHashes` and work as `Authorization: Bearer` for MCP clients that cannot do OAuth or refresh.

## Bot profile

After login, the dashboard header, Bot profile card, and MCP `initialize` `serverInfo` default to the **live Anytype account** (read-only): `name || global_name` and avatar, fetched from the user's upstream MCP (`users.<id>.upstreamUrl`, or `backend.url` when the backend is Streamable HTTP) via `initialize` + `tools/call` `API-get-member-me`. If `icon_image` is a file id, the gateway first asks the user's `space-helper` (`GET /files/{space_id}/{file_id}`), which streams the bytes from the local Anytype API v2 (`GET /v2/spaces/{space_id}/files/{file_id}/content`) using `ANYTYPE_API_KEY` (optional `ANYTYPE_API_BASE_URL`, default `http://127.0.0.1:31012`) configured on the helper. Only `image/*` responses up to 5 MiB are accepted. If the helper is unavailable, the gateway falls back to `API-download-file`. Upstream calls use a short timeout (~3s) and an in-memory cache (5 minutes on success, 60 seconds on failure) so page loads stay fast. If Anytype is unreachable, the UI falls back to the configured `displayName` / placeholder SVG and never fails the page.

Users can still set a **local override** name and icon (PNG/JPEG/WebP, size-capped). Local values win until "Reset to default". Persisted as:

- `/data/profiles/<user>.json`
- `/data/uploads/<user>-avatar.<ext>`

API: `GET/PUT /api/bot-profile`, `POST /api/bot-profile/reset-name`, `GET/POST/DELETE /api/bot-profile/icon` (HTML reset: `POST /api/bot-profile/icon/reset`). `GET` always returns an image: the uploaded file, else the cached Anytype avatar, else a default SVG placeholder.

The gateway still **attempts** to PATCH/PUT common Anytype account endpoints when a local override is saved; the local HTTP API typically does **not** expose profile mutation. That failure is non-fatal.

## Spaces (invite by link, no SSH)

The dashboard **Spaces** section lists the user's Anytype spaces and accepts an invite link:

- `https://<host>/<cid>#<key>`
- `anytype://invite/?cid=<cid>&key=<key>`

| Endpoint | Purpose |
| --- | --- |
| `GET /api/spaces` | List spaces for the authenticated user (`protected: true` when `id` is in `spaceControl.protectedSpaceIds`). Empty lists and transient helper failures (`fetch failed`, restart/sync) return `200` with `spaces: []` and a friendly `message` such as `"No spaces available"` / `"No spaces available right now."` — never raw helper errors. |
| `POST /api/spaces/join` | Join via invite link (strict server-side validation). |
| `POST /api/spaces/:spaceId/leave` or `DELETE /api/spaces/:spaceId` | Leave. Protected ids return `400` (`Personal space cannot be left`). |

Malformed links (shell metacharacters, wrong scheme, short cid/key) return `400`. Invite keys are **never** written to the audit log.

Join result is either immediate or **pending** — if Anytype needs approval, open Desktop → **Members → Requests**.

### space-helper (internal only)

Each user maps to an optional `spaceControl` (or `spaceControlUrl` + `spaceControlToken`) pointing at `space-helper/` — a ~80-line Node server that:

1. Checks a Bearer token
2. Validates the invite URL
3. Runs `execFile(anytype, ['space', 'list'|'join'|'leave', ...])` — **array args, never a shell**
4. Serves avatar/file images via `GET /files/{space_id}/{file_id}` when `ANYTYPE_API_KEY` is set on the helper

Do not publish helper ports. Do not mount Docker sockets. Helpers talk to `anytype` on the private compose network.

## Login with GitHub (optional)

When `GITHUB_CLIENT_ID` and `GITHUB_CLIENT_SECRET` are set, `/login`, the OAuth consent flow (`/authorize`) and `/admin/login` show **Continua con GitHub**. The password form stays available as a fallback. Without those variables nothing changes: password login only.

### 1. Create the GitHub OAuth App

GitHub → Settings → Developer settings → **OAuth Apps** → New OAuth App:

- Homepage URL: your `publicBaseUrl` (e.g. `https://mcp.example.com`)
- Authorization callback URL: **`${publicBaseUrl}/oauth/github/callback`** (e.g. `https://mcp.example.com/oauth/github/callback`)

Generate a client secret. The gateway only requests the `read:user` scope, uses state + PKCE (S256), and throws the GitHub access token away right after reading the user id and login.

### 2. Environment variables

| Variable | Purpose |
| --- | --- |
| `GITHUB_CLIENT_ID` | OAuth App client id. Required to turn GitHub login on. |
| `GITHUB_CLIENT_SECRET` | OAuth App client secret. Required. Never logged. |
| `GITHUB_BOOTSTRAP_ADMINS` | Comma-separated GitHub logins (e.g. `nllptrx`) that are always admins. They are re-asserted at every boot and cannot be disabled, demoted or removed from the UI. Write `login:id` (e.g. `nllptrx:1234567`, id from `https://api.github.com/users/<login>`) to pin the GitHub numeric id up front instead of on first login. |
| `GITHUB_AUTHORIZE_URL`, `GITHUB_TOKEN_URL`, `GITHUB_API_BASE_URL` | Optional overrides of the GitHub endpoints (tests use a local fake). |

Optional `config.json` block:

```json
"github": { "enabled": true, "allowPasswordFallback": true, "seedUsers": true }
```

- `enabled: false` turns GitHub login off even if the variables are set.
- `allowPasswordFallback: false` hides the password forms and makes `POST /login`, `/auth/login` and `/admin/login` return `403`. Static API tokens keep working. It requires at least one `GITHUB_BOOTSTRAP_ADMINS` entry, so an administrator can always sign in.
- `seedUsers: false` skips the automatic mapping of `config.users` keys described below: only bootstrap admins are created, and every other GitHub login is enrolled deliberately from the admin UI.
- With GitHub on, `users.<id>.passwordHash` becomes optional (GitHub-only accounts).

### 3. Who can sign in

The SQLite table `github_identities` maps **one GitHub login to one account** (a key of `config.users`):

- At boot every key of `config.users` is offered once as a GitHub login mapped to itself (`nllptrx` → `nllptrx`, `vntcpt` → `vntcpt`). Later admin edits, deletes included, are never undone. **This trusts that each key is the GitHub login of that person**: whoever owns that GitHub username and signs in first gets the account. If that is not guaranteed, set `seedUsers: false` and enroll logins from the admin UI instead.
- The first successful login pins the GitHub numeric id. A different GitHub account that later takes over the same login (rename) is refused.
- Unknown, disabled or unmapped logins see one generic “Accesso non consentito” page; the attempt is audited as `auth.github.denied`. State/PKCE failures are audited as `auth.github.failed`.
- `/admin` via GitHub requires an enabled identity with the admin flag. The config `admin` password login keeps working.

A completed GitHub login creates the same session as the password login (`login` session + `agw_access` cookie, or an `admin_sessions` row) and continues where the user started: the dashboard, the consent page of the pending `/authorize` request, or `/admin`.

### 4. Admin UI: Utenti GitHub

`/admin` shows a **Utenti GitHub** section (table, add form, inline toggles, remove with confirmation). JSON API, admin session required:

| Endpoint | Purpose |
| --- | --- |
| `GET /admin/api/github-identities` | List identities, available accounts (with `displayName`) and bootstrap admins. |
| `POST /admin/api/github-identities` | `{ login, userId?, isAdmin?, enabled? }` |
| `PATCH /admin/api/github-identities/:login` | `{ userId?, isAdmin?, enabled? }` (`userId: null` = admin-only identity) |
| `DELETE /admin/api/github-identities/:login` | Remove an identity. |

Mutations need a same-origin `Origin`/`Referer` (`publicBaseUrl` or `allowedOrigins`) and the `X-CSRF-Token` shown on the admin page. The last enabled GitHub admin and bootstrap admins cannot be removed or disabled. Disabling an identity, changing its account or removing it revokes that account's interactive sessions, access/refresh tokens and MCP sessions (static API tokens from config are unaffected). This table only governs GitHub sign-in: the account's password login (if fallback is on) and static API tokens keep working, so remove those in `config.json` to cut an account off completely. Every change is audited as `admin.identity.create|update|delete`.

### Upgrading

The migration only adds the tables `github_identities` and `github_seeded_logins` (`CREATE TABLE IF NOT EXISTS`, run at every boot). Existing sessions, access/refresh tokens, MCP sessions, OAuth clients and codes, profiles and Anytype accounts keep working.

## Admin event log

`admin.username` / `admin.passwordHash` are **not** MCP users.

- `GET/POST /admin/login`, `POST /admin/logout`
- `GET /admin` HTML table
- `GET /admin/api/events?user=&from=&to=&type=`

Events include `auth.login`, `auth.refresh`, `auth.logout`, `auth.github.denied`, `auth.github.failed`, `admin.identity.*`, `mcp.connect`, `mcp.request`, `tools/call`, `spaces.join`, `spaces.leave` with actor, timestamp, read/write class, tool name, `space_id` when present, status, latency. Passwords, Bearer tokens, refresh tokens, Anytype API keys, and invite keys are never logged.

Unauthenticated `/admin` → `302` to `/admin/login`. `/admin/api/events` → `401`. Regular MCP users cannot sign in as admin.

## Cloudflare Tunnel

1. Create a tunnel whose origin is `http://127.0.0.1:8080` (or `http://gateway:8080` on the Docker network).
2. Set `publicBaseUrl` and `allowedOrigins` to `https://your-hostname`.
3. Keep `trustProxy: true` so `X-Forwarded-Proto` / `CF-Connecting-IP` work.
4. Do not expose `31012`/`31013` or space-helper ports through the tunnel.

## Configuration

`GATEWAY_CONFIG_PATH` (default `./config.json`). See `config.example.json` — it contains **no real secrets**.

```json
{
  "users": {
    "alessandro": {
      "backend": { "type": "http", "url": "http://anytype-mcp-alessandro:3001/mcp" },
      "spaceControl": { "url": "http://space-helper-alessandro:8787", "token": "..." }
    }
  }
}
```

## Development

```bash
npm run typecheck
npm test
npm run build
```

Node.js 22 LTS. SQLite via `node:sqlite` (`--experimental-sqlite`). Zero runtime npm dependencies.

## Brand assets

Neutral geometry inspired by a warm, quiet workspace aesthetic — **not** Anytype trademarks or logos.

| File | Use |
| --- | --- |
| `assets/logo.svg` | README |
| `public/assets/login-icon.svg` | `/login` and `/admin/login` |
| `public/assets/bot-icon.svg` | Default bot avatar when no custom icon is uploaded |
| `public/favicon.svg` | Vector favicon |
| `public/favicon.png` | PNG fallback |
| `public/favicon.ico` | ICO fallback |

## License

MIT
