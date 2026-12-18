import type { SpaceControlConfig, SpaceInfo, SpaceJoinResult } from "../types.js";
import { isObject } from "../util.js";
import { assertSpaceId, parseInviteLink, scrubInvite } from "./invite.js";

export class SpaceControlError extends Error {
  status: number;
  constructor(message: string, status = 502) {
    super(message);
    this.name = "SpaceControlError";
    this.status = status;
  }
}

export async function listSpaces(
  control: SpaceControlConfig,
): Promise<SpaceInfo[]> {
  const res = await helperFetch(control, "GET", "/spaces");
  const body = await readJson(res);
  const list = Array.isArray(body["spaces"])
    ? body["spaces"]
    : Array.isArray(body["data"])
      ? body["data"]
      : [];
  const protectedIds = new Set(control.protectedSpaceIds ?? []);
  return list
    .map(mapSpace)
    .filter((s): s is SpaceInfo => s !== null)
    .map((s) => ({ ...s, protected: protectedIds.has(s.id) }));
}

/** Deleted CLI tombstones (`state: removed|deleted` or `account_status: SpaceDeleted`). */
export function isTombstoneSpace(value: unknown): boolean {
  if (!isObject(value)) {
    return false;
  }
  const state = String(value["state"] ?? value["status"] ?? "").toLowerCase();
  if (state === "removed" || state === "deleted") {
    return true;
  }
  const account = String(value["accountStatus"] ?? value["account_status"] ?? "");
  return account.toLowerCase() === "spacedeleted";
}

export async function joinSpace(
  control: SpaceControlConfig,
  inviteRaw: string,
): Promise<SpaceJoinResult> {
  const parsed = parseInviteLink(inviteRaw);
  const res = await helperFetch(control, "POST", "/spaces/join", {
    inviteUrl: parsed.normalized,
  });
  const body = await readJson(res);
  const rawStatus = String(body["status"] ?? body["state"] ?? "").toLowerCase();
  const message = scrubInvite(
    String(body["message"] ?? body["detail"] ?? defaultJoinMessage(rawStatus)),
  );
  const pending =
    rawStatus.includes("pending") ||
    rawStatus.includes("request") ||
    rawStatus.includes("approval") ||
    /pending|request|approval|waiting/i.test(message);
  const spaceId =
    typeof body["spaceId"] === "string"
      ? body["spaceId"]
      : typeof body["space_id"] === "string"
        ? body["space_id"]
        : null;
  return {
    status: pending ? "pending" : "joined",
    spaceId: spaceId && /^[A-Za-z0-9._-]{8,128}$/.test(spaceId) ? spaceId : null,
    message: pending
      ? message ||
        "Join requested. If the space requires approval, check Anytype Desktop → Members → Requests."
      : message || "Joined the space.",
  };
}

export async function leaveSpace(
  control: SpaceControlConfig,
  spaceIdRaw: string,
): Promise<void> {
  const spaceId = assertSpaceId(spaceIdRaw);
  await helperFetch(control, "POST", "/spaces/leave", { spaceId });
}

async function helperFetch(
  control: SpaceControlConfig,
  method: string,
  path: string,
  jsonBody?: unknown,
): Promise<Response> {
  let res: Response;
  try {
    res = await fetch(`${control.url}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${control.token}`,
        ...(jsonBody ? { "content-type": "application/json" } : {}),
        accept: "application/json",
      },
      body: jsonBody ? JSON.stringify(jsonBody) : undefined,
      signal: AbortSignal.timeout(20_000),
    });
  } catch (err) {
    throw new SpaceControlError(
      `space helper unreachable: ${scrubInvite((err as Error).message)}`,
      503,
    );
  }
  if (!res.ok) {
    let detail = `space helper HTTP ${res.status}`;
    try {
      const body = await res.json();
      if (isObject(body) && typeof body["error"] === "string") {
        detail = body["error"];
      } else if (isObject(body) && typeof body["message"] === "string") {
        detail = body["message"];
      }
    } catch {
      /* ignore */
    }
    throw new SpaceControlError(scrubInvite(detail), res.status >= 400 && res.status < 500 ? res.status : 502);
  }
  return res;
}

async function readJson(res: Response): Promise<Record<string, unknown>> {
  try {
    const parsed: unknown = await res.json();
    return isObject(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function mapSpace(value: unknown): SpaceInfo | null {
  if (!isObject(value) || isTombstoneSpace(value)) {
    return null;
  }
  const id = String(value["id"] ?? value["spaceId"] ?? value["space_id"] ?? "");
  if (!id) {
    return null;
  }
  const rawName = value["name"];
  return {
    id,
    name: typeof rawName === "string" ? rawName : "",
    status: String(value["status"] ?? value["state"] ?? "unknown"),
    protected: false,
  };
}

function defaultJoinMessage(status: string): string {
  if (status.includes("pending") || status.includes("request")) {
    return "Join requested. If the space requires approval, check Anytype Desktop → Members → Requests.";
  }
  return "Joined the space.";
}
