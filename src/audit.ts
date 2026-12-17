import { appendFile, chmod } from "node:fs/promises";
import { dirname } from "node:path";
import type { Store, EventInsert } from "./store.js";
import { ensureDir, iso, redactValue } from "./util.js";

export class AuditLogger {
  constructor(
    private readonly store: Store,
    private readonly jsonlPath: string,
  ) {}

  async record(event: EventInsert): Promise<number> {
    const safe: EventInsert = {
      ...event,
      detail:
        event.detail && looksJson(event.detail)
          ? JSON.stringify(redactValue("detail", JSON.parse(event.detail)))
          : sanitizeDetail(event.detail ?? null),
    };
    const id = this.store.insertEvent(safe);
    const line = JSON.stringify({
      ts: iso(safe.ts),
      user: safe.userId,
      session_id: safe.sessionId,
      mcp_session_id: safe.mcpSessionId,
      type: safe.type,
      action_class: safe.actionClass,
      mcp_method: safe.method,
      tool_name: safe.toolName,
      space_id: safe.spaceId,
      spaces: safe.spaces,
      status: safe.status,
      latency_ms: safe.latencyMs,
      ip: safe.ip,
      detail: safe.detail,
    });
    await ensureDir(dirname(this.jsonlPath));
    await appendFile(this.jsonlPath, line + "\n", { encoding: "utf8", mode: 0o600 });
    await chmod(this.jsonlPath, 0o600).catch(() => undefined);
    return id;
  }
}

function looksJson(value: string): boolean {
  const trimmed = value.trim();
  return trimmed.startsWith("{") || trimmed.startsWith("[");
}

function sanitizeDetail(detail: string | null): string | null {
  if (!detail) {
    return null;
  }
  if (
    /bearer\s+[a-z0-9._~+/-]+=*/i.test(detail) ||
    /scrypt\$|sha256\$|password|refresh_token|access_token|invite/i.test(detail)
  ) {
    return "[redacted]";
  }
  return detail;
}
