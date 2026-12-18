import { readFile, unlink } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { AppConfig, BotProfile, UserBackendConfig } from "../types.js";
import { ensureDir, isObject, writeFileAtomic } from "../util.js";

export const DEFAULT_BOT_ICON_PATH = "/assets/bot-icon.svg";
export const DEFAULT_BOT_ICON_MIME = "image/svg+xml";

/** Last-resort placeholder if the public SVG asset cannot be read. */
export const EMBEDDED_DEFAULT_BOT_ICON = Buffer.from(
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 96 96" fill="none" role="img" aria-label="Bot placeholder">
  <rect width="96" height="96" rx="24" fill="#F4EFE6"/>
  <rect x="24" y="30" width="48" height="42" rx="14" stroke="#1C1917" stroke-width="3.5"/>
  <path d="M48 30V16" stroke="#1C1917" stroke-width="3.5" stroke-linecap="round"/>
  <circle cx="48" cy="14" r="5" fill="#C45C26"/>
  <circle cx="39" cy="48" r="4.5" fill="#1C1917"/>
  <circle cx="57" cy="48" r="4.5" fill="#C45C26"/>
</svg>
`,
  "utf8",
);

export async function defaultBotIcon(
  publicDir: string,
): Promise<{ data: Buffer; mime: string }> {
  try {
    const data = await readFile(join(publicDir, "assets", "bot-icon.svg"));
    if (data.length > 0) {
      return { data, mime: DEFAULT_BOT_ICON_MIME };
    }
  } catch {
    /* use embedded copy */
  }
  return { data: EMBEDDED_DEFAULT_BOT_ICON, mime: DEFAULT_BOT_ICON_MIME };
}

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
const JPEG = Buffer.from([0xff, 0xd8, 0xff]);
const WEBP = Buffer.from("WEBP");

export class BotProfileStore {
  constructor(
    private readonly dataDir: string,
    private readonly config: AppConfig,
  ) {}

  private profilesDir(): string {
    return join(this.dataDir, "profiles");
  }

  private uploadsDir(): string {
    return join(this.dataDir, "uploads");
  }

  private profilePath(userId: string): string {
    return join(this.profilesDir(), `${userId}.json`);
  }

  async get(userId: string): Promise<BotProfile> {
    const path = this.profilePath(userId);
    try {
      const raw = JSON.parse(await readFile(path, "utf8")) as unknown;
      if (isObject(raw) && typeof raw["name"] === "string") {
        const sync = isObject(raw["anytypeSync"]) ? raw["anytypeSync"] : {};
        return {
          userId,
          name: raw["name"],
          iconRelativePath:
            typeof raw["iconRelativePath"] === "string"
              ? raw["iconRelativePath"]
              : null,
          iconMime: typeof raw["iconMime"] === "string" ? raw["iconMime"] : null,
          updatedAt:
            typeof raw["updatedAt"] === "number" ? raw["updatedAt"] : Date.now(),
          anytypeSync: {
            attempted: Boolean(sync["attempted"]),
            synced: Boolean(sync["synced"]),
            note:
              typeof sync["note"] === "string"
                ? sync["note"]
                : defaultSyncNote(),
          },
        };
      }
    } catch {
      /* missing or invalid */
    }
    const display = this.config.users[userId]?.displayName ?? userId;
    return {
      userId,
      name: display,
      iconRelativePath: null,
      iconMime: null,
      updatedAt: 0,
      anytypeSync: {
        attempted: false,
        synced: false,
        note: defaultSyncNote(),
      },
    };
  }

  async setName(userId: string, name: string): Promise<BotProfile> {
    const trimmed = name.trim();
    if (trimmed.length < 1 || trimmed.length > 80) {
      throw new Error("bot name must be 1-80 characters");
    }
    const current = await this.get(userId);
    const next: BotProfile = {
      ...current,
      name: trimmed,
      updatedAt: Date.now(),
    };
    next.anytypeSync = await syncToAnytype(this.config.users[userId]?.backend, next);
    await this.save(next);
    return next;
  }

  async setIcon(
    userId: string,
    data: Buffer,
    declaredMime?: string,
  ): Promise<BotProfile> {
    const detected = detectImage(data, declaredMime);
    if (!detected) {
      throw new Error("icon must be a PNG, JPEG, or WebP image");
    }
    await ensureDir(this.uploadsDir(), 0o700);
    const current = await this.get(userId);
    if (current.iconRelativePath) {
      const prev = resolve(this.dataDir, current.iconRelativePath);
      if (prev.startsWith(resolve(this.dataDir))) {
        await unlink(prev).catch(() => undefined);
      }
    }
    const relative = join("uploads", `${userId}-avatar${detected.ext}`);
    await writeFileAtomic(join(this.dataDir, relative), data, 0o600);
    const next: BotProfile = {
      ...current,
      iconRelativePath: relative,
      iconMime: detected.mime,
      updatedAt: Date.now(),
    };
    next.anytypeSync = await syncToAnytype(this.config.users[userId]?.backend, next);
    await this.save(next);
    return next;
  }

  async readIcon(userId: string): Promise<{ data: Buffer; mime: string } | null> {
    const profile = await this.get(userId);
    if (!profile.iconRelativePath || !profile.iconMime) {
      return null;
    }
    const abs = resolve(this.dataDir, profile.iconRelativePath);
    if (!abs.startsWith(resolve(this.dataDir))) {
      return null;
    }
    try {
      const data = await readFile(abs);
      return { data, mime: profile.iconMime };
    } catch {
      return null;
    }
  }

  async clearIcon(userId: string): Promise<BotProfile> {
    const current = await this.get(userId);
    if (current.iconRelativePath) {
      const prev = resolve(this.dataDir, current.iconRelativePath);
      if (prev.startsWith(resolve(this.dataDir))) {
        await unlink(prev).catch(() => undefined);
      }
    }
    const next: BotProfile = {
      ...current,
      iconRelativePath: null,
      iconMime: null,
      updatedAt: Date.now(),
    };
    next.anytypeSync = await syncToAnytype(this.config.users[userId]?.backend, next);
    await this.save(next);
    return next;
  }

  private async save(profile: BotProfile): Promise<void> {
    await ensureDir(this.profilesDir(), 0o700);
    await writeFileAtomic(
      this.profilePath(profile.userId),
      JSON.stringify(
        {
          name: profile.name,
          iconRelativePath: profile.iconRelativePath,
          iconMime: profile.iconMime,
          updatedAt: profile.updatedAt,
          anytypeSync: profile.anytypeSync,
        },
        null,
        2,
      ),
      0o600,
    );
  }
}

export function detectImage(
  data: Buffer,
  declaredMime?: string,
): { mime: string; ext: string } | null {
  if (data.length < 12) {
    return null;
  }
  if (data.subarray(0, 4).equals(PNG)) {
    return { mime: "image/png", ext: ".png" };
  }
  if (data[0] === JPEG[0] && data[1] === JPEG[1] && data[2] === JPEG[2]) {
    return { mime: "image/jpeg", ext: ".jpg" };
  }
  if (
    data.subarray(0, 4).toString("ascii") === "RIFF" &&
    data.subarray(8, 12).equals(WEBP)
  ) {
    return { mime: "image/webp", ext: ".webp" };
  }
  void declaredMime;
  return null;
}

function defaultSyncNote(): string {
  return "Stored locally in the gateway. Anytype's local HTTP API does not expose bot profile name/avatar mutation; the name and icon are reflected across the gateway UI and MCP initialize metadata.";
}

export async function syncToAnytype(
  backend: UserBackendConfig | undefined,
  profile: BotProfile,
): Promise<BotProfile["anytypeSync"]> {
  const note = defaultSyncNote();
  if (!backend) {
    return { attempted: false, synced: false, note };
  }
  const { baseUrl, apiKey } = resolveAnytypeTarget(backend);
  if (!baseUrl || !apiKey) {
    return { attempted: false, synced: false, note };
  }
  const endpoints = [
    { method: "PATCH", url: `${baseUrl}/v1/account`, body: { name: profile.name } },
    { method: "PUT", url: `${baseUrl}/v1/account`, body: { name: profile.name } },
    { method: "PATCH", url: `${baseUrl}/v1/members/me`, body: { name: profile.name } },
  ];
  for (const endpoint of endpoints) {
    try {
      const res = await fetch(endpoint.url, {
        method: endpoint.method,
        headers: {
          authorization: `Bearer ${apiKey}`,
          "content-type": "application/json",
        },
        body: JSON.stringify(endpoint.body),
        signal: AbortSignal.timeout(2500),
      });
      if (res.ok) {
        return {
          attempted: true,
          synced: true,
          note: "Updated locally and synced to the Anytype instance.",
        };
      }
    } catch {
      /* try next */
    }
  }
  return { attempted: true, synced: false, note };
}

function resolveAnytypeTarget(backend: UserBackendConfig): {
  baseUrl: string | null;
  apiKey: string | null;
} {
  let baseUrl = backend.anytypeApiBaseUrl ?? null;
  let apiKey = backend.anytypeApiKey ?? null;
  if (backend.type === "stdio") {
    const env = backend.env ?? {};
    baseUrl = baseUrl ?? env["ANYTYPE_API_BASE_URL"] ?? null;
    apiKey = apiKey ?? env["ANYTYPE_API_KEY"] ?? null;
    if (!apiKey && env["OPENAPI_MCP_HEADERS"]) {
      try {
        const headers = JSON.parse(env["OPENAPI_MCP_HEADERS"]) as Record<string, string>;
        const auth = headers["Authorization"] ?? headers["authorization"];
        if (auth?.toLowerCase().startsWith("bearer ")) {
          apiKey = auth.slice(7).trim();
        }
      } catch {
        /* ignore */
      }
    }
  }
  if (backend.type === "http") {
    if (!apiKey && backend.authorization?.toLowerCase().startsWith("bearer ")) {
      apiKey = backend.authorization.slice(7).trim();
    }
  }
  if (baseUrl) {
    baseUrl = baseUrl.replace(/\/+$/, "");
  }
  return { baseUrl, apiKey };
}
