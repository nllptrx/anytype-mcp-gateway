import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, it } from "node:test";
import { runInNewContext } from "node:vm";
import { adminEventsPage, CLEAR_FLASH_PARAMS_SCRIPT, dashboardPage } from "../src/ui/html.js";
import type { BotProfile } from "../src/types.js";

const NOW = Date.UTC(2026, 11, 20, 10, 0, 0);

const profile: BotProfile = {
  userId: "alessandro",
  name: "Alessandro bot",
  nameCustom: false,
  nameSource: "default",
  iconRelativePath: null,
  iconMime: null,
  iconSource: "default",
  updatedAt: NOW,
  anytypeSync: { attempted: false, synced: false, note: "" },
};

function renderDashboard(input: { message?: string; error?: string } = {}): string {
  return dashboardPage({
    userId: "alessandro",
    profile,
    sessions: [
      {
        id: "sess_0123456789abcdef",
        userId: "alessandro",
        createdAt: NOW,
        expiresAt: NOW + 3600_000,
        lastSeenAt: NOW,
        revokedAt: null,
        userAgent: null,
        ip: null,
        kind: "login",
      },
    ],
    mcpUrl: "https://gw.example/mcp",
    spaces: {
      configured: true,
      items: [{ id: "bafyreib4pff766vhpbxbhjbqqnsh5emeznvujayjj4z2iu533ckj4bvbki.2bx9tjqqte8rw", name: "Personal", status: "active", protected: false }],
    },
    ...input,
  });
}

function renderAdmin(): string {
  return adminEventsPage({
    events: [],
    users: ["alessandro"],
    filter: {},
    admin: "nllptrx",
    github: {
      csrfToken: "csrf",
      accounts: [{ id: "alessandro", displayName: "Alessandro bot" }],
      identities: [
        {
          login: "nllptrx",
          userId: "alessandro",
          displayName: "Alessandro bot",
          enabled: true,
          isAdmin: true,
          bootstrap: true,
          githubIdPinned: false,
          createdAt: NOW,
          updatedAt: NOW,
          lastLoginAt: NOW,
        },
      ],
    },
  });
}

function cssRule(css: string, selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const block = css.match(new RegExp(`(?:^|\\n)${escaped}\\s*\\{[^}]+\\}`))?.[0];
  assert.ok(block, `${selector} rule missing`);
  return block;
}

describe("table layout", () => {
  for (const [name, html] of [
    ["dashboard", renderDashboard()],
    ["admin", renderAdmin()],
  ] as const) {
    it(`wraps every ${name} table in the shared scroll container`, () => {
      const tables = html.match(/<table\b/g) ?? [];
      const wrapped = html.match(/<div class="table-wrap">\s*<table\b/g) ?? [];
      assert.ok(tables.length > 0, `no tables rendered on ${name}`);
      assert.equal(wrapped.length, tables.length);
    });
  }

  it("keeps the GitHub handle and its badges in one aligned row", () => {
    assert.match(renderAdmin(), /<div class="cell-user">\s*<span class="gh-login">@nllptrx<\/span>/);
  });

  it("scrolls tables horizontally instead of crushing or wrapping cells", async () => {
    const css = await readFile(join(process.cwd(), "public/assets/app.css"), "utf8");
    const wrap = cssRule(css, ".table-wrap");
    assert.match(wrap, /overflow-x:\s*auto/);
    assert.match(wrap, /max-width:\s*100%/);
    assert.match(cssRule(css, ".table-wrap > table"), /min-width:\s*max-content/);
    assert.match(cssRule(css, ".table-wrap th, .table-wrap td"), /white-space:\s*nowrap/);
    const user = cssRule(css, ".cell-user");
    assert.match(user, /display:\s*flex/);
    assert.match(user, /align-items:\s*center/);
  });
});

describe("dashboard flash banner", () => {
  function runClearScript(href: string): string | null {
    let replaced: string | null = null;
    runInNewContext(CLEAR_FLASH_PARAMS_SCRIPT, {
      URL,
      location: { href },
      history: {
        state: null,
        replaceState: (_state: unknown, _title: string, url: string) => {
          replaced = url;
        },
      },
    });
    return replaced;
  }

  it("ships the script that clears flash params from the address bar", () => {
    const html = renderDashboard({ message: "Left the space." });
    assert.match(html, /<p class="flash ok">Left the space\.<\/p>/);
    assert.ok(html.includes(CLEAR_FLASH_PARAMS_SCRIPT));
  });

  it("strips message and error so a reload does not show the banner again", () => {
    assert.equal(runClearScript("https://gw.example/?message=Left%20the%20space."), "/");
    assert.equal(runClearScript("https://gw.example/?error=boom&tab=spaces#spaces"), "/?tab=spaces#spaces");
  });

  it("leaves URLs without flash params untouched", () => {
    assert.equal(runClearScript("https://gw.example/?tab=spaces"), null);
  });
});
