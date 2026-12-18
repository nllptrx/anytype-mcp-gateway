import { createServer } from "node:http";
import { execFile } from "node:child_process";
import { timingSafeEqual } from "node:crypto";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const TOKEN = process.env.SPACE_HELPER_TOKEN ?? "";
const BIN = process.env.ANYTYPE_BIN || "anytype";
const HOST = process.env.HOST || "0.0.0.0";
const PORT = Number(process.env.PORT || 8787);
const CID = /^[A-Za-z0-9][A-Za-z0-9._-]{7,200}$/;
const KEY = /^[A-Za-z0-9._~+/-]+=*$/;
// Space ids may be short aliases (e.g. "m3mbae"); file/icon ids are CIDs.
const FILE_REF = /^[A-Za-z0-9][A-Za-z0-9._-]{0,200}$/;
const API_BASE = (process.env.ANYTYPE_API_BASE_URL || "http://127.0.0.1:31012").replace(/\/+$/, "");
const API_KEY = process.env.ANYTYPE_API_KEY || "";
export const MAX_FILE_BYTES = 5 * 1024 * 1024;

function authorized(req) {
  const hdr = req.headers.authorization ?? "";
  const got = hdr.startsWith("Bearer ") ? hdr.slice(7) : "";
  const a = Buffer.from(got);
  const b = Buffer.from(TOKEN);
  return a.length === b.length && timingSafeEqual(a, b);
}

function execAnytype(args) {
  return new Promise((resolvePromise, reject) => {
    execFile(BIN, args, { timeout: 25000, encoding: "utf8" }, (err, stdout, stderr) => {
      if (err) {
        reject(Object.assign(err, { stdout, stderr }));
        return;
      }
      resolvePromise({ stdout, stderr });
    });
  });
}

function parseInvite(raw) {
  if (typeof raw !== "string" || /[\n\r\0;|`$(){}\\<>]/.test(raw)) {
    throw new Error("invalid invite");
  }
  const url = new URL(raw.trim());
  if (url.protocol === "anytype:") {
    const cid = url.searchParams.get("cid") ?? "";
    const key = url.searchParams.get("key") ?? "";
    if (!CID.test(cid) || !KEY.test(key)) throw new Error("invalid invite");
    return `anytype://invite/?cid=${cid}&key=${key}`;
  }
  if (url.protocol === "https:") {
    const cid = url.pathname.split("/").filter(Boolean)[0] ?? "";
    const key = decodeURIComponent(url.hash.slice(1));
    if (!CID.test(cid) || !KEY.test(key)) throw new Error("invalid invite");
    return `https://${url.hostname}/${cid}#${key}`;
  }
  throw new Error("invalid invite");
}

/** Deleted CLI tombstones (`state: removed|deleted` or `account_status: SpaceDeleted`). */
export function isTombstoneSpace(row) {
  if (!row || typeof row !== "object") {
    return false;
  }
  const state = String(row.state ?? row.status ?? "").toLowerCase();
  if (state === "removed" || state === "deleted") {
    return true;
  }
  const account = String(row.accountStatus ?? row.account_status ?? "");
  return account.toLowerCase() === "spacedeleted";
}

/** Parse `anytype space list --json` (or a text table fallback). Empty names stay "". */
export function parseList(stdout) {
  try {
    const parsed = JSON.parse(stdout);
    const rows = Array.isArray(parsed)
      ? parsed
      : Array.isArray(parsed?.result?.spaces)
        ? parsed.result.spaces
        : Array.isArray(parsed?.spaces)
          ? parsed.spaces
          : Array.isArray(parsed?.data)
            ? parsed.data
            : [];
    return rows
      .filter((r) => r && !isTombstoneSpace(r))
      .map((r) => ({
        id: r.id ?? r.spaceId ?? r.space_id,
        name: typeof r.name === "string" ? r.name : "",
        status: String(r.state ?? r.status ?? "ok"),
      }))
      .filter((r) => r.id);
  } catch {
    const lines = stdout.trim().split(/\r?\n/).slice(1);
    return lines
      .map((line) => {
        const [id, ...rest] = line.trim().split(/\s+/);
        const status = rest.length ? rest.pop() : "ok";
        return id ? { id, name: rest.join(" ") || "", status } : null;
      })
      .filter((r) => r && !isTombstoneSpace(r));
  }
}

function classifyJoin(text) {
  const t = text.toLowerCase();
  if (/pending|request|approval|waiting/.test(t)) return "pending";
  return "joined";
}

/**
 * Stream a file/icon from the local Anytype API.
 * GET /v2/spaces/{space_id}/files/{file_id}/content (Anytype API v2).
 * Only image/* responses within MAX_FILE_BYTES are returned.
 */
async function serveFile(res, spaceId, fileId) {
  if (!API_KEY) {
    send(res, 503, { error: "file_fetch_unavailable" });
    return;
  }
  const target = `${API_BASE}/v2/spaces/${encodeURIComponent(spaceId)}/files/${encodeURIComponent(fileId)}/content`;
  let upstream;
  try {
    upstream = await fetch(target, {
      headers: { authorization: `Bearer ${API_KEY}` },
      redirect: "error",
      signal: AbortSignal.timeout(10000),
    });
  } catch {
    send(res, 502, { error: "upstream_unreachable" });
    return;
  }
  if (!upstream.ok) {
    await upstream.body?.cancel().catch(() => undefined);
    send(res, upstream.status === 404 ? 404 : 502, { error: "file_unavailable" });
    return;
  }
  const mime = String(upstream.headers.get("content-type") || "")
    .split(";")[0]
    .trim()
    .toLowerCase();
  const declared = Number(upstream.headers.get("content-length") || "0");
  if (!mime.startsWith("image/") || declared > MAX_FILE_BYTES) {
    await upstream.body?.cancel().catch(() => undefined);
    send(res, 415, { error: "not_an_image" });
    return;
  }
  const chunks = [];
  let size = 0;
  try {
    for await (const chunk of upstream.body ?? []) {
      size += chunk.length;
      if (size > MAX_FILE_BYTES) {
        send(res, 413, { error: "file_too_large" });
        return;
      }
      chunks.push(Buffer.from(chunk));
    }
  } catch {
    if (!res.headersSent) send(res, 502, { error: "upstream_read_failed" });
    return;
  }
  const data = Buffer.concat(chunks);
  res.writeHead(200, {
    "content-type": mime,
    "content-length": String(data.length),
    "cache-control": "no-store",
  });
  res.end(data);
}

function send(res, status, body) {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

async function readJson(req) {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const raw = Buffer.concat(chunks).toString("utf8");
  return raw ? JSON.parse(raw) : {};
}

export function startSpaceHelper() {
  if (!TOKEN || TOKEN.length < 16) {
    console.error("SPACE_HELPER_TOKEN must be set (min 16 chars)");
    process.exit(1);
  }
  createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", "http://helper.local");
      if (req.method === "GET" && url.pathname === "/health") {
        send(res, 200, { status: "ok" });
        return;
      }
      if (!authorized(req)) {
        send(res, 401, { error: "unauthorized" });
        return;
      }
      const fileMatch = /^\/files\/([^/]+)\/([^/]+)$/.exec(url.pathname);
      if (req.method === "GET" && fileMatch) {
        let spaceId;
        let fileId;
        try {
          spaceId = decodeURIComponent(fileMatch[1]);
          fileId = decodeURIComponent(fileMatch[2]);
        } catch {
          send(res, 400, { error: "invalid file reference" });
          return;
        }
        if (!FILE_REF.test(spaceId) || !FILE_REF.test(fileId)) {
          send(res, 400, { error: "invalid file reference" });
          return;
        }
        await serveFile(res, spaceId, fileId);
        return;
      }
      if (req.method === "GET" && url.pathname === "/spaces") {
        const { stdout } = await execAnytype(["space", "list", "--json"]);
        send(res, 200, { spaces: parseList(stdout) });
        return;
      }
      if (req.method === "POST" && url.pathname === "/spaces/join") {
        const inviteUrl = parseInvite((await readJson(req)).inviteUrl);
        try {
          const { stdout, stderr } = await execAnytype(["space", "join", inviteUrl, "--json"]);
          const text = `${stdout}\n${stderr}`;
          send(res, 200, { status: classifyJoin(text), message: classifyJoin(text) === "pending"
            ? "Join requested. Approve it in Anytype Desktop → Members → Requests."
            : "Joined the space.", spaceId: null });
        } catch (err) {
          const text = `${err.stdout ?? ""}\n${err.stderr ?? err.message}`;
          if (classifyJoin(text) === "pending") {
            send(res, 200, { status: "pending", message: "Join requested. Approve it in Anytype Desktop → Members → Requests." });
            return;
          }
          throw err;
        }
        return;
      }
      if (req.method === "POST" && url.pathname === "/spaces/leave") {
        const spaceId = String((await readJson(req)).spaceId ?? "");
        if (!CID.test(spaceId)) {
          send(res, 400, { error: "invalid space id" });
          return;
        }
        await execAnytype(["space", "leave", spaceId, "--json"]);
        send(res, 200, { ok: true });
        return;
      }
      send(res, 404, { error: "not_found" });
    } catch (err) {
      send(res, 400, { error: err.message || "helper_error" });
    }
  }).listen(PORT, HOST, () => {
    console.log(`space-helper listening on ${HOST}:${PORT}`);
  });
}

const startedDirectly =
  Boolean(process.argv[1]) &&
  fileURLToPath(import.meta.url) === resolve(process.argv[1]);
if (startedDirectly) {
  startSpaceHelper();
}
