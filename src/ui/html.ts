import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULT_MAX_UPLOAD_BYTES } from "../config.js";
import { hashedPublicPath } from "../http/static.js";
import { DEFAULT_BOT_ICON_PATH } from "../profiles/bot.js";
import { escapeHtml, formatByteSize, iso } from "../util.js";
import type { SerializedIdentity } from "../admin/github-identities.js";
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

const GITHUB_MARK = `<svg class="gh-mark" viewBox="0 0 16 16" width="20" height="20" aria-hidden="true" focusable="false"><path fill="currentColor" d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.013 8.013 0 0016 8c0-4.42-3.58-8-8-8z"/></svg>`;

export type LoginPageOptions = {
  action: string;
  error?: string;
  hint?: string;
  next?: string;
  admin?: boolean;
  /** "Continue with GitHub" entry point; omitted when GitHub is not configured. */
  github?: { href: string };
  /** Show the username/password form (defaults to true). */
  passwordForm?: boolean;
};

export function loginPage(opts: LoginPageOptions): string {
  const title = opts.admin ? "Admin sign in" : "Sign in";
  const showPassword = opts.passwordForm !== false;
  const passwordForm = `
      <form method="post" action="${escapeHtml(opts.action)}" class="card form">
        ${opts.next ? `<input type="hidden" name="next" value="${escapeHtml(opts.next)}">` : ""}
        <label>Username
          <input name="username" autocomplete="username" required${opts.github ? "" : " autofocus"}>
        </label>
        <label>Password
          <input name="password" type="password" autocomplete="${opts.admin ? "current-password" : "current-password"}" required>
        </label>
        <button type="submit">Continue</button>
      </form>`;
  const github = opts.github
    ? `
      <div class="card sso">
        <a class="button github" href="${escapeHtml(opts.github.href)}">${GITHUB_MARK}<span>Continua con GitHub</span></a>
        <p class="meta">${
          opts.admin
            ? "Accesso riservato agli utenti GitHub con ruolo admin."
            : "Accedi con il tuo account GitHub abilitato dall'amministratore."
        }</p>
      </div>
      ${showPassword ? `<p class="divider"><span>oppure con password</span></p>` : ""}`
    : "";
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
      ${github}${showPassword ? passwordForm : ""}
    `,
  });
}

export function githubDeniedPage(opts: { retryHref: string; failed?: boolean }): string {
  const heading = opts.failed ? "Accesso non riuscito" : "Accesso non consentito";
  return layout({
    title: `${heading} · MCP Gateway`,
    heading,
    body: `
      <section class="card">
        <p>${
          opts.failed
            ? "La richiesta di accesso con GitHub è scaduta o non è valida. Riprova dall'inizio."
            : "Questo account GitHub non è abilitato ad accedere a questo gateway. Se pensi sia un errore, contatta l'amministratore."
        }</p>
        <p><a class="button ghost" href="${escapeHtml(opts.retryHref)}">Torna all'accesso</a></p>
      </section>
    `,
  });
}

/** Drops one-shot flash query params from the address bar so a reload does not show the banner again. */
export const CLEAR_FLASH_PARAMS_SCRIPT = `
  (() => {
    const url = new URL(location.href);
    if (!url.searchParams.has("message") && !url.searchParams.has("error")) return;
    url.searchParams.delete("message");
    url.searchParams.delete("error");
    history.replaceState(history.state, "", url.pathname + url.search + url.hash);
  })();`;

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
    scripts: `${CLEAR_FLASH_PARAMS_SCRIPT}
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

export type AdminGithubSection = {
  identities: SerializedIdentity[];
  accounts: Array<{ id: string; displayName: string }>;
  csrfToken: string;
};

function githubUsersSection(github: AdminGithubSection): string {
  const accountOptions = (selected: string | null) =>
    [
      `<option value=""${selected === null ? " selected" : ""}>Nessun account (solo admin)</option>`,
      ...github.accounts.map(
        (a) =>
          `<option value="${escapeHtml(a.id)}"${selected === a.id ? " selected" : ""}>${escapeHtml(a.displayName)} (${escapeHtml(a.id)})</option>`,
      ),
    ].join("");
  const rows = github.identities
    .map((identity) => {
      const login = escapeHtml(identity.login);
      const locked = identity.bootstrap;
      return `
        <tr data-login="${login}">
          <td data-label="Utente GitHub">
            <div class="cell-user">
              <span class="gh-login">@${login}</span>
              ${identity.bootstrap ? `<span class="badge">bootstrap</span>` : ""}
              ${identity.githubIdPinned ? "" : `<span class="badge muted" title="L'ID GitHub verrà fissato al primo accesso">non ancora verificato</span>`}
            </div>
          </td>
          <td data-label="Account">
            <select data-field="userId" aria-label="Account mappato per @${login}">${accountOptions(identity.userId)}</select>
          </td>
          <td data-label="Attivo" class="toggle">
            <label class="switch"><input type="checkbox" data-field="enabled"${identity.enabled ? " checked" : ""}${locked ? " disabled" : ""} aria-label="Attivo per @${login}"><span>Attivo</span></label>
          </td>
          <td data-label="Admin" class="toggle">
            <label class="switch"><input type="checkbox" data-field="isAdmin"${identity.isAdmin ? " checked" : ""}${locked ? " disabled" : ""} aria-label="Admin per @${login}"><span>Admin</span></label>
          </td>
          <td data-label="Ultimo accesso" class="nowrap">${identity.lastLoginAt ? `<time datetime="${escapeHtml(iso(identity.lastLoginAt))}">${escapeHtml(`${iso(identity.lastLoginAt).slice(0, 16).replace("T", " ")} UTC`)}</time>` : `<span class="meta">mai</span>`}</td>
          <td class="row-actions">${
            locked
              ? `<span class="meta">Protetto</span>`
              : `<button type="button" class="ghost danger" data-action="delete">Rimuovi</button>`
          }</td>
        </tr>`;
    })
    .join("");
  return `
    <section class="card" id="github-users" data-csrf="${escapeHtml(github.csrfToken)}">
      <h2>Utenti GitHub</h2>
      <p class="meta">Ogni login GitHub accede a un solo account Anytype. Disattivare un utente, cambiarne l'account o rimuoverlo revoca subito le sessioni e i token emessi dell'account collegato. Login con password e token API statici in config non dipendono da questa tabella.</p>
      <p class="flash error" id="gh-error" role="alert" hidden></p>
      <p class="flash ok" id="gh-ok" role="status" hidden></p>
      <form id="gh-add" class="filters gh-add">
        <label>Login GitHub
          <input name="login" required pattern="[A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38}" autocomplete="off" spellcheck="false" placeholder="es. octocat">
        </label>
        <label>Account
          <select name="userId">${accountOptions(null)}</select>
        </label>
        <label class="switch inline"><input type="checkbox" name="isAdmin"><span>Admin</span></label>
        <button type="submit">Aggiungi</button>
      </form>
      <div class="table-wrap">
        <table class="gh-table">
          <thead>
            <tr><th>Utente GitHub</th><th>Account</th><th>Attivo</th><th>Admin</th><th>Ultimo accesso</th><th></th></tr>
          </thead>
          <tbody>${rows || `<tr><td colspan="6">Nessun utente GitHub</td></tr>`}</tbody>
        </table>
      </div>
    </section>`;
}

const GITHUB_USERS_SCRIPT = `
  (() => {
    const root = document.getElementById("github-users");
    if (!root) return;
    const csrf = root.getAttribute("data-csrf") || "";
    const errorBox = document.getElementById("gh-error");
    const okBox = document.getElementById("gh-ok");
    const show = (box, text) => {
      errorBox.hidden = true; okBox.hidden = true;
      if (!text) return;
      box.textContent = text; box.hidden = false;
    };
    const call = async (method, path, body) => {
      const res = await fetch("/admin/api/github-identities" + path, {
        method,
        credentials: "same-origin",
        headers: { "content-type": "application/json", accept: "application/json", "x-csrf-token": csrf },
        body: body ? JSON.stringify(body) : undefined,
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error_description || "Operazione non riuscita (" + res.status + ").");
      return data;
    };
    const done = (message) => { sessionStorage.setItem("gh-flash", message); location.reload(); };
    const flash = sessionStorage.getItem("gh-flash");
    if (flash) { sessionStorage.removeItem("gh-flash"); show(okBox, flash); }
    document.getElementById("gh-add").addEventListener("submit", async (event) => {
      event.preventDefault();
      const form = event.currentTarget;
      try {
        await call("POST", "", {
          login: form.login.value.trim(),
          userId: form.userId.value || null,
          isAdmin: form.isAdmin.checked,
          enabled: true,
        });
        done("Utente GitHub aggiunto.");
      } catch (err) { show(errorBox, err.message); }
    });
    root.querySelectorAll("tr[data-login]").forEach((row) => {
      const login = row.getAttribute("data-login");
      const path = "/" + encodeURIComponent(login);
      row.querySelectorAll("[data-field]").forEach((input) => {
        input.addEventListener("change", async () => {
          const field = input.getAttribute("data-field");
          const value = input.type === "checkbox" ? input.checked : (input.value || null);
          const risky = (field === "enabled" && value === false) || field === "userId";
          if (risky && !confirm("Le sessioni attive dell'account attuale di @" + login + " verranno revocate. Continuare?")) {
            location.reload();
            return;
          }
          try {
            const data = await call("PATCH", path, { [field]: value });
            done("Utente @" + login + " aggiornato" + (data.revokedSessions ? ": " + data.revokedSessions + " sessioni revocate." : "."));
          } catch (err) { show(errorBox, err.message); setTimeout(() => location.reload(), 2500); }
        });
      });
      const del = row.querySelector("[data-action=delete]");
      if (del) del.addEventListener("click", async () => {
        if (!confirm("Rimuovere @" + login + "? Le sue sessioni attive verranno revocate.")) return;
        try {
          await call("DELETE", path);
          done("Utente @" + login + " rimosso.");
        } catch (err) { show(errorBox, err.message); }
      });
    });
  })();
`;

export function adminEventsPage(input: {
  events: EventRecord[];
  users: string[];
  filter: { user?: string; from?: string; to?: string; type?: string };
  admin?: string;
  github?: AdminGithubSection;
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
        <td class="space-id" title="${escapeHtml(e.spaceId ?? "")}"><code>${escapeHtml(e.spaceId ?? "")}</code></td>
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
    user: input.admin ?? "admin",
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
      ${input.github ? githubUsersSection(input.github) : ""}
      <form method="post" action="/admin/logout">
        <button class="ghost" type="submit">Admin log out</button>
      </form>
    `,
    scripts: input.github ? GITHUB_USERS_SCRIPT : undefined,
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
