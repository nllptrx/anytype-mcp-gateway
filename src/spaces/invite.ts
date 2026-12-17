export type ParsedInvite = {
  kind: "https" | "anytype";
  cid: string;
  host: string | null;
  normalized: string;
};

const CID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{7,200}$/;
const KEY_RE = /^[A-Za-z0-9._~+/-]+=*$/;
const SHELL_META = /[\n\r\0;|`$(){}\\<>]/;

export class InviteParseError extends Error {
  constructor(message = "invalid invite link") {
    super(message);
    this.name = "InviteParseError";
  }
}

export function parseInviteLink(raw: unknown): ParsedInvite {
  if (typeof raw !== "string") {
    throw new InviteParseError("invite link is required");
  }
  const trimmed = raw.trim();
  if (trimmed.length < 16 || trimmed.length > 1500) {
    throw new InviteParseError("invite link length is invalid");
  }
  if (SHELL_META.test(trimmed)) {
    throw new InviteParseError("invite link contains forbidden characters");
  }

  if (trimmed.startsWith("anytype://")) {
    let url: URL;
    try {
      url = new URL(trimmed);
    } catch {
      throw new InviteParseError("invite link is not a valid URL");
    }
    if (url.protocol !== "anytype:") {
      throw new InviteParseError("unsupported invite scheme");
    }
    const hostPath = `${url.hostname}${url.pathname}`.replace(/\/+$/, "");
    if (hostPath !== "invite" && hostPath !== "/invite") {
      throw new InviteParseError("anytype invite host must be invite");
    }
    const cid = url.searchParams.get("cid") ?? "";
    const key = url.searchParams.get("key") ?? "";
    assertCidKey(cid, key);
    return {
      kind: "anytype",
      cid,
      host: null,
      normalized: `anytype://invite/?cid=${encodeURIComponent(cid)}&key=${encodeURIComponent(key)}`,
    };
  }

  if (trimmed.startsWith("https://")) {
    let url: URL;
    try {
      url = new URL(trimmed);
    } catch {
      throw new InviteParseError("invite link is not a valid URL");
    }
    if (url.protocol !== "https:") {
      throw new InviteParseError("https invite links are required");
    }
    if (url.username || url.password) {
      throw new InviteParseError("invite link must not include credentials");
    }
    if (!url.hostname || url.hostname.length > 253) {
      throw new InviteParseError("invite host is invalid");
    }
    const parts = url.pathname.split("/").filter(Boolean);
    if (parts.length !== 1) {
      throw new InviteParseError("https invite path must be /<cid>");
    }
    const cid = parts[0] ?? "";
    const key = decodeURIComponent(url.hash.replace(/^#/, ""));
    assertCidKey(cid, key);
    return {
      kind: "https",
      cid,
      host: url.hostname,
      normalized: `https://${url.hostname}/${cid}#${key}`,
    };
  }

  throw new InviteParseError(
    "invite link must be https://<host>/<cid>#<key> or anytype://invite/?cid=<cid>&key=<key>",
  );
}

export function assertSpaceId(spaceId: string): string {
  const id = spaceId.trim();
  if (!CID_RE.test(id) || SHELL_META.test(id)) {
    throw new InviteParseError("invalid space id");
  }
  return id;
}

export function scrubInvite(text: string): string {
  return text
    .replace(/anytype:\/\/invite\/\?[^\s"'<>]+/gi, "anytype://invite/?[redacted]")
    .replace(/https:\/\/[^\s"'<>#]+#[^\s"'<>]+/gi, "https://[redacted]")
    .replace(/([?&](?:key|cid)=)[^&\s"'<>]+/gi, "$1[redacted]");
}

function assertCidKey(cid: string, key: string): void {
  if (!CID_RE.test(cid) || !KEY_RE.test(key)) {
    throw new InviteParseError("invite cid/key format is invalid");
  }
  if (key.length < 8 || key.length > 400) {
    throw new InviteParseError("invite key length is invalid");
  }
}
