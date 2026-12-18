import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULT_MAX_UPLOAD_BYTES } from "../config.js";
import { hashedPublicPath } from "../http/static.js";
import { DEFAULT_BOT_ICON_PATH } from "../profiles/bot.js";
import { escapeHtml, formatByteSize, iso } from "../util.js";
import type { AuthSession, BotProfile, EventRecord, SpaceInfo } from "../types.js";

const PUBLIC_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "public");
export const APP_CSS_HREF = hashedPublicPath(PUBLIC_DIR, "/assets/app.css");

const BOT_ICON_API = "/api/bot-profile/icon";

export function spaceDisplayName(space: Pick<SpaceInfo, "id" | "name" | "protected">): string {
  const name = space.name.trim();
  if (name && name !== space.id) {
    return name;
  }
  return space.protected ? "Personal space" : "Unnamed space";
}

function botAvatarImg(className: string, cacheBust = 0): string {
  const src = `${BOT_ICON_API}?v=${cacheBust}`;
  return `<img class="${className}" src="${escapeHtml(src)}" alt="" onerror="this.onerror=null;this.src='${DEFAULT_BOT_ICON_PATH}'">`;
}

export function layout(input: {
  title: string;
  body: string;
  heading?: string;
  user?: string;
  iconUrl?: string | null;
  scripts?: string;
}): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${escapeHtml(input.title)}</title>
  <link rel="icon" href="/favicon.svg" type="image/svg+xml">
  <link rel="alternate icon" href="/favicon.png" type="image/png">
  <link rel="stylesheet" href="${APP_CSS_HREF}">
</head>
<body>
  <div class="shell">
    <header class="top">
      <a class="brand" href="/">
        <img src="/assets/login-icon.svg" alt="" width="36" height="36">
        <span>Anytype MCP Gateway</span>
      </a>
      ${
        input.user
          ? `<div class="who">
              ${
                input.iconUrl
                  ? `<img class="avatar" src="${escapeHtml(input.iconUrl)}" alt="" onerror="this.onerror=null;this.src='${DEFAULT_BOT_ICON_PATH}'">`
                  : ""
              }
              <span>${escapeHtml(input.user)}</span>
            </div>`
          : ""
      }
    </header>
    <main>
      ${input.heading ? `<h1>${escapeHtml(input.heading)}</h1>` : ""}
      ${input.body}
    </main>
    <footer>
      <span>Self-hosted MCP gateway</span>
    </footer>
  </div>
  ${input.scripts ? `<script>${input.scripts}</script>` : ""}
</body>
</html>`;
}

export function loginPage(opts: {
  action: string;
  error?: string;
  hint?: string;
  next?: string;
  admin?: boolean;
}): string {
  const title = opts.admin ? "Admin sign in" : "Sign in";
  return layout({
    title: `${title} · MCP Gateway`,
    heading: title,
    body: `
      <div class="hero-icon">
        <img src="/assets/login-icon.svg" alt="" width="72" height="72">
      </div>
      <p class="lede">${
        opts.admin
          ? "Administrator access to the persistent event log. This is separate from MCP user accounts."
          : "Authenticate to receive a session-bound Bearer token for the Streamable HTTP MCP endpoint."
      }</p>
      ${opts.error ? `<p class="flash error">${escapeHtml(opts.error)}</p>` : ""}
      ${opts.hint ? `<p class="flash">${escapeHtml(opts.hint)}</p>` : ""}
      <form method="post" action="${escapeHtml(opts.action)}" class="card form">
        ${opts.next ? `<input type="hidden" name="next" value="${escapeHtml(opts.next)}">` : ""}
        <label>Username
          <input name="username" autocomplete="username" required autofocus>
        </label>
        <label>Password
          <input name="password" type="password" autocomplete="${opts.admin ? "current-password" : "current-password"}" required>
        </label>
        <button type="submit">Continue</button>
      </form>
    `,
  });
}

export function dashboardPage(input: {
  userId: string;
  profile: BotProfile;
  sessions: AuthSession[];
  issued?: {
    accessToken: string;
    refreshToken: string;
    expiresIn: number;
    sessionId: string;
  };
  mcpUrl: string;
  maxUploadBytes?: number;
  message?: string;
  error?: string;
  spaces?: {
    configured: boolean;
    items: SpaceInfo[];
    error?: string | null;
    emptyMessage?: string | null;
  };
}): string {
  const issued = input.issued
    ? `
      <section class="card warn">
        <h2>Tokens issued</h2>
        <p>Copy these now. The access token is also stored in an HttpOnly cookie for this dashboard. Tokens are never written to logs.</p>
        <label>Access Bearer token
          <div class="copy-row">
            <input id="access" readonly value="${escapeHtml(input.issued.accessToken)}">
            <button type="button" data-copy="access">Copy</button>
          </div>
        </label>
        <label>Refresh token
          <div class="copy-row">
            <input id="refresh" readonly value="${escapeHtml(input.issued.refreshToken)}">
            <button type="button" data-copy="refresh">Copy</button>
          </div>
        </label>
        <p class="meta">Expires in ${input.issued.expiresIn}s · session <code>${escapeHtml(input.issued.sessionId)}</code></p>
      </section>`
    : "";

  const sessions = input.sessions
    .map(
      (s) => `
        <tr>
          <td><code>${escapeHtml(s.id)}</code></td>
          <td>${escapeHtml(s.kind)}</td>
          <td>${escapeHtml(iso(s.createdAt))}</td>
          <td>${escapeHtml(iso(s.expiresAt))}</td>
          <td>
            <form method="post" action="/auth/sessions/${encodeURIComponent(s.id)}/revoke">
              <button class="ghost" type="submit">Revoke</button>
            </form>
          </td>
        </tr>`,
    )
    .join("");

  return layout({
    title: "Dashboard · MCP Gateway",
    heading: input.profile.name,
    user: input.profile.name,
    iconUrl: `${BOT_ICON_API}?v=${input.profile.updatedAt}`,
    body: `
      ${input.message ? `<p class="flash ok">${escapeHtml(input.message)}</p>` : ""}
      ${input.error ? `<p class="flash error">${escapeHtml(input.error)}</p>` : ""}
      ${issued}
      <section class="card">
        <h2>MCP endpoint</h2>
        <p>Point Streamable HTTP clients at this URL with <code>Authorization: Bearer &lt;token&gt;</code>.</p>
        <div class="copy-row">
          <input id="mcp" readonly value="${escapeHtml(input.mcpUrl)}">
          <button type="button" data-copy="mcp">Copy</button>
        </div>
      </section>
      <section class="card">
        <h2>Bot profile</h2>
        <p class="meta">${escapeHtml(input.profile.anytypeSync.note)}</p>
        ${
          input.profile.anytypeSync.attempted
            ? `<p class="meta">Anytype sync: ${input.profile.anytypeSync.synced ? "applied" : "not available on this instance"}.</p>`
            : ""
        }
        <div class="bot-preview">
          ${botAvatarImg("avatar avatar-lg", input.profile.updatedAt)}
          <p class="meta">${
            input.profile.iconSource === "upload"
              ? "Custom bot icon"
              : input.profile.iconSource === "anytype"
                ? "Anytype account icon"
                : "Default placeholder icon"
          }</p>
        </div>
        <form method="post" action="/api/bot-profile" class="form">
          <label>Bot name
            <input name="name" maxlength="80" value="${escapeHtml(input.profile.name)}" required>
          </label>
          <button type="submit">Save name</button>
        </form>
        ${
          input.profile.nameCustom
            ? `<form method="post" action="/api/bot-profile/reset-name" class="form">
          <button class="ghost" type="submit">Reset to default</button>
        </form>`
            : ""
        }
        <form method="post" action="/api/bot-profile/icon" enctype="multipart/form-data" class="form">
          <label>Bot icon (PNG, JPEG, or WebP, max ${escapeHtml(formatByteSize(input.maxUploadBytes ?? DEFAULT_MAX_UPLOAD_BYTES))})
            <input name="icon" type="file" accept="image/png,image/jpeg,image/webp" required>
          </label>
          <button type="submit">Upload icon</button>
        </form>
        ${
          input.profile.iconRelativePath
            ? `<form method="post" action="/api/bot-profile/icon/reset" class="form">
          <button class="ghost" type="submit">Reset to default icon</button>
        </form>`
            : ""
        }
      </section>
      ${spacesSection(input.spaces)}
      <section class="card">
        <h2>Sessions</h2>
        <div class="table-wrap">
          <table>
            <thead>
              <tr><th>ID</th><th>Kind</th><th>Created</th><th>Expires</th><th></th></tr>
            </thead>
            <tbody>${sessions || `<tr><td colspan="5">No sessions</td></tr>`}</tbody>
          </table>
        </div>
        <form method="post" action="/auth/logout" class="table-actions">
          <button class="ghost" type="submit">Log out current session</button>
        </form>
      </section>
    `,
    scripts: `
      document.querySelectorAll("[data-copy]").forEach((btn) => {
        btn.addEventListener("click", async () => {
          const id = btn.getAttribute("data-copy");
          const el = document.getElementById(id);
          if (!el) return;
          await navigator.clipboard.writeText(el.value);
          btn.textContent = "Copied";
          setTimeout(() => { btn.textContent = "Copy"; }, 1200);
        });
      });
    `,
  });
}

function spacesSection(
  spaces:
    | {
        configured: boolean;
        items: SpaceInfo[];
        error?: string | null;
        emptyMessage?: string | null;
      }
    | undefined,
): string {
  if (!spaces) {
    return "";
  }
  if (!spaces.configured) {
    return `
      <section class="card">
        <h2>Spaces</h2>
        <p class="meta">Space control is not configured for this user. Ask the operator to set <code>spaceControl.url</code> and <code>spaceControl.token</code> pointing at this user's internal space-helper.</p>
      </section>`;
  }
  const rows = spaces.items
    .map(
      (s) => `
        <tr>
          <td>${escapeHtml(spaceDisplayName(s))}</td>
          <td class="space-id" title="${escapeHtml(s.id)}"><code>${escapeHtml(s.id)}</code></td>
          <td>${escapeHtml(s.status)}</td>
          <td class="space-actions">${
            s.protected
              ? `<span class="meta">Protected</span>`
              : `<form method="post" action="/api/spaces/${encodeURIComponent(s.id)}/leave">
              <button class="ghost" type="submit">Leave</button>
            </form>`
          }</td>
        </tr>`,
    )
    .join("");
  const emptyText = spaces.emptyMessage ?? "No spaces available";
  return `
    <section class="card">
      <h2>Spaces</h2>
      <p>Join a space from your phone or browser by pasting an Anytype invite link. No SSH required. If the space needs approval, open Anytype Desktop → Members → Requests.</p>
      <form method="post" action="/api/spaces/join" class="form">
        <label>Paste Anytype invite link
          <input name="invite" placeholder="https://invite.example/<cid>#&lt;key&gt; or anytype://invite/?cid=&hellip;&amp;key=&hellip;" required>
        </label>
        <button type="submit">Join space</button>
      </form>
      <div class="table-wrap">
        <table>
          <thead><tr><th>Name</th><th>ID</th><th>Status</th><th></th></tr></thead>
          <tbody>${rows || `<tr><td colspan="4">${escapeHtml(emptyText)}</td></tr>`}</tbody>
        </table>
      </div>
    </section>`;
}

export function authorizePage(input: {
  clientId: string;
  redirectUri: string;
  state?: string;
  query: string;
  userId: string;
}): string {
  return layout({
    title: "Authorize · MCP Gateway",
    heading: "Authorize application",
    user: input.userId,
    body: `
      <section class="card">
        <p><code>${escapeHtml(input.clientId)}</code> wants to access your MCP endpoint.</p>
        <p class="meta">Redirect: ${escapeHtml(input.redirectUri)}</p>
        <div class="consent-actions">
          <form method="post" action="/authorize?${escapeHtml(input.query)}">
            <input type="hidden" name="consent" value="allow">
            <button type="submit">Allow</button>
          </form>
          <form method="post" action="/authorize?${escapeHtml(input.query)}">
            <input type="hidden" name="consent" value="deny">
            <button class="ghost" type="submit">Deny</button>
          </form>
        </div>
      </section>
    `,
  });
}

export function adminEventsPage(input: {
  events: EventRecord[];
  users: string[];
  filter: { user?: string; from?: string; to?: string; type?: string };
}): string {
  const rows = input.events
    .map(
      (e) => `
      <tr>
        <td>${escapeHtml(iso(e.ts))}</td>
        <td>${escapeHtml(e.userId ?? "")}</td>
        <td>${escapeHtml(e.type)}</td>
        <td>${escapeHtml(e.actionClass)}</td>
        <td>${escapeHtml(e.method ?? "")}</td>
        <td>${escapeHtml(e.toolName ?? "")}</td>
        <td>${escapeHtml(e.spaceId ?? "")}</td>
        <td>${escapeHtml(e.status ?? "")}</td>
        <td>${e.latencyMs ?? ""}</td>
      </tr>`,
    )
    .join("");
  const userOpts = [
    `<option value="">All users</option>`,
    ...input.users.map(
      (u) =>
        `<option value="${escapeHtml(u)}" ${input.filter.user === u ? "selected" : ""}>${escapeHtml(u)}</option>`,
    ),
  ].join("");
  return layout({
    title: "Admin · MCP Gateway",
    heading: "Event log",
    user: "admin",
    body: `
      <section class="card">
        <form method="get" action="/admin" class="filters">
          <label>User
            <select name="user">${userOpts}</select>
          </label>
          <label>From
            <input type="datetime-local" name="from" value="${escapeHtml(input.filter.from ?? "")}">
          </label>
          <label>To
            <input type="datetime-local" name="to" value="${escapeHtml(input.filter.to ?? "")}">
          </label>
          <label>Type
            <input name="type" placeholder="auth.login" value="${escapeHtml(input.filter.type ?? "")}">
          </label>
          <button type="submit">Filter</button>
        </form>
        <div class="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Time</th><th>User</th><th>Type</th><th>Class</th>
                <th>Method</th><th>Tool</th><th>Space</th><th>Status</th><th>ms</th>
              </tr>
            </thead>
            <tbody>${rows || `<tr><td colspan="9">No events</td></tr>`}</tbody>
          </table>
        </div>
      </section>
      <form method="post" action="/admin/logout">
        <button class="ghost" type="submit">Admin log out</button>
      </form>
    `,
  });
}

export function mapEventRow(row: Record<string, unknown>): EventRecord {
  let spaces: string[] | null = null;
  if (typeof row["spaces"] === "string") {
    try {
      const parsed = JSON.parse(row["spaces"]);
      if (Array.isArray(parsed)) {
        spaces = parsed.filter((x): x is string => typeof x === "string");
      }
    } catch {
      spaces = null;
    }
  }
  return {
    id: Number(row["id"]),
    ts: Number(row["ts"]),
    userId: row["user_id"] == null ? null : String(row["user_id"]),
    sessionId: row["session_id"] == null ? null : String(row["session_id"]),
    mcpSessionId: row["mcp_session_id"] == null ? null : String(row["mcp_session_id"]),
    type: String(row["type"]),
    actionClass: String(row["action_class"]) as EventRecord["actionClass"],
    method: row["method"] == null ? null : String(row["method"]),
    toolName: row["tool_name"] == null ? null : String(row["tool_name"]),
    spaceId: row["space_id"] == null ? null : String(row["space_id"]),
    spaces,
    status: row["status"] == null ? null : String(row["status"]),
    latencyMs: row["latency_ms"] == null ? null : Number(row["latency_ms"]),
    ip: row["ip"] == null ? null : String(row["ip"]),
    detail: row["detail"] == null ? null : String(row["detail"]),
  };
}
