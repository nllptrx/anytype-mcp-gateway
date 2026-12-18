import type { AuditLogger } from "../audit.js";
import {
  joinSpace,
  leaveSpace,
  SpaceControlError,
} from "../spaces/client.js";
import { assertSpaceId, InviteParseError } from "../spaces/invite.js";
import { friendlySpaceActionError } from "../spaces/messages.js";
import type {
  JsonRpcId,
  JsonRpcMessage,
  JsonRpcRequest,
  JsonRpcResponse,
  UserConfig,
} from "../types.js";
import { extractToolName, isObject } from "../util.js";
import { isJsonRpcRequest } from "./jsonrpc.js";

export const JOIN_SPACE_TOOL = "API-join-space";
export const LEAVE_SPACE_TOOL = "API-leave-space";

const GATEWAY_SPACE_TOOL_NAMES = new Set([JOIN_SPACE_TOOL, LEAVE_SPACE_TOOL]);

export const GATEWAY_SPACE_TOOLS = [
  {
    name: JOIN_SPACE_TOOL,
    description:
      "Join an Anytype shared space using an invite link (backed by the gateway's space helper).",
    inputSchema: {
      type: "object",
      properties: {
        invite_url: {
          type: "string",
          description:
            "Anytype space invite URL (e.g. https://invite.any.coop/... or anytype://...)",
        },
      },
      required: ["invite_url"],
      additionalProperties: false,
    },
  },
  {
    name: LEAVE_SPACE_TOOL,
    description:
      "Leave an Anytype space by its space ID (refuses protected personal spaces).",
    inputSchema: {
      type: "object",
      properties: {
        space_id: {
          type: "string",
          description: "The ID of the space to leave",
        },
      },
      required: ["space_id"],
      additionalProperties: false,
    },
  },
] as const;

export function isGatewaySpaceToolName(name: string | null): boolean {
  return name != null && GATEWAY_SPACE_TOOL_NAMES.has(name);
}

export function splitGatewaySpaceToolCalls(messages: JsonRpcMessage[]): {
  gatewayRequests: JsonRpcRequest[];
  rest: JsonRpcMessage[];
} {
  const gatewayRequests: JsonRpcRequest[] = [];
  const rest: JsonRpcMessage[] = [];
  for (const message of messages) {
    if (
      isJsonRpcRequest(message) &&
      message.method === "tools/call" &&
      isGatewaySpaceToolName(extractToolName(message.params))
    ) {
      gatewayRequests.push(message);
    } else {
      rest.push(message);
    }
  }
  return { gatewayRequests, rest };
}

export function inviteUrlFromArgs(args: unknown): string | null {
  if (!isObject(args)) {
    return null;
  }
  for (const key of ["invite_url", "inviteUrl", "url", "invite"]) {
    const value = args[key];
    if (typeof value === "string" && value.trim().length > 0) {
      return value;
    }
  }
  return null;
}

export function spaceIdFromArgs(args: unknown): string | null {
  if (!isObject(args)) {
    return null;
  }
  for (const key of ["space_id", "spaceId"]) {
    const value = args[key];
    if (typeof value === "string" && value.trim().length > 0) {
      return value;
    }
  }
  return null;
}

export function injectGatewaySpaceTools(value: unknown): unknown {
  return injectTools(value, 0);
}

export async function executeGatewaySpaceTool(input: {
  request: JsonRpcRequest;
  user: UserConfig;
  audit: AuditLogger;
  userId: string;
  sessionId: string;
  mcpSessionId: string;
}): Promise<JsonRpcResponse> {
  const name = extractToolName(input.request.params);
  const args = isObject(input.request.params)
    ? input.request.params["arguments"]
    : undefined;
  if (name === JOIN_SPACE_TOOL) {
    return executeJoin(input, args);
  }
  if (name === LEAVE_SPACE_TOOL) {
    return executeLeave(input, args);
  }
  return mcpToolResult(input.request.id, {
    error: "unknown_tool",
    error_description: `Unknown gateway tool ${name ?? ""}`.trim(),
  }, true);
}

function injectTools(value: unknown, depth: number): unknown {
  if (depth > 8 || value == null) {
    return value;
  }
  if (Array.isArray(value)) {
    let changed = false;
    const next = value.map((item) => {
      const mapped = injectTools(item, depth + 1);
      if (mapped !== item) {
        changed = true;
      }
      return mapped;
    });
    return changed ? next : value;
  }
  if (!isObject(value)) {
    return value;
  }
  if (Array.isArray(value["tools"])) {
    const withTools = appendGatewayTools(value["tools"]);
    if (withTools !== value["tools"]) {
      return { ...value, tools: withTools };
    }
  }
  const result = value["result"];
  if (isObject(result) && Array.isArray(result["tools"])) {
    const withTools = appendGatewayTools(result["tools"]);
    if (withTools !== result["tools"]) {
      return { ...value, result: { ...result, tools: withTools } };
    }
  }
  return value;
}

function appendGatewayTools(tools: unknown[]): unknown[] {
  const names = new Set<string>();
  for (const tool of tools) {
    if (isObject(tool) && typeof tool["name"] === "string") {
      names.add(tool["name"]);
    }
  }
  const extra = GATEWAY_SPACE_TOOLS.filter((tool) => !names.has(tool.name));
  if (extra.length === 0) {
    return tools;
  }
  return [...tools, ...extra];
}

async function executeJoin(
  input: {
    request: JsonRpcRequest;
    user: UserConfig;
    audit: AuditLogger;
    userId: string;
    sessionId: string;
    mcpSessionId: string;
  },
  args: unknown,
): Promise<JsonRpcResponse> {
  const started = Date.now();
  const control = input.user.spaceControl;
  if (!control) {
    await record(input, {
      type: "spaces.join",
      spaceId: null,
      status: "503",
      started,
      detail: "space_control_unconfigured",
    });
    return mcpToolResult(input.request.id, {
      error: "space_control_unconfigured",
      error_description: "Space control is not configured for this user.",
    }, true);
  }
  const invite = inviteUrlFromArgs(args);
  try {
    if (!invite) {
      throw new InviteParseError("invite_url is required");
    }
    const result = await joinSpace(control, invite);
    await record(input, {
      type: "spaces.join",
      spaceId: result.spaceId,
      status: result.status === "pending" ? "202" : "200",
      started,
      detail: result.status,
    });
    return mcpToolResult(input.request.id, {
      status: result.status,
      space_id: result.spaceId,
      message: result.message,
    });
  } catch (err) {
    const status =
      err instanceof InviteParseError
        ? 400
        : err instanceof SpaceControlError
          ? err.status
          : 502;
    await record(input, {
      type: "spaces.join",
      spaceId: null,
      status: String(status),
      started,
      detail: "join failed",
    });
    return mcpToolResult(input.request.id, {
      error: status === 400 ? "invalid_invite" : "space_helper_error",
      error_description: friendlySpaceActionError((err as Error).message),
    }, true);
  }
}

async function executeLeave(
  input: {
    request: JsonRpcRequest;
    user: UserConfig;
    audit: AuditLogger;
    userId: string;
    sessionId: string;
    mcpSessionId: string;
  },
  args: unknown,
): Promise<JsonRpcResponse> {
  const started = Date.now();
  const control = input.user.spaceControl;
  if (!control) {
    await record(input, {
      type: "spaces.leave",
      spaceId: spaceIdFromArgs(args),
      status: "503",
      started,
      detail: "space_control_unconfigured",
    });
    return mcpToolResult(input.request.id, {
      error: "space_control_unconfigured",
      error_description: "Space control is not configured for this user.",
    }, true);
  }
  const rawId = spaceIdFromArgs(args);
  try {
    if (!rawId) {
      throw new InviteParseError("space_id is required");
    }
    const id = assertSpaceId(rawId);
    if (control.protectedSpaceIds?.includes(id)) {
      await record(input, {
        type: "spaces.leave",
        spaceId: id,
        status: "400",
        started,
        detail: "protected space",
      });
      return mcpToolResult(input.request.id, {
        error: "protected_space",
        error_description: "Personal space cannot be left",
      }, true);
    }
    await leaveSpace(control, id);
    await record(input, {
      type: "spaces.leave",
      spaceId: id,
      status: "200",
      started,
    });
    return mcpToolResult(input.request.id, { ok: true, space_id: id });
  } catch (err) {
    const status =
      err instanceof InviteParseError
        ? 400
        : err instanceof SpaceControlError
          ? err.status
          : 502;
    await record(input, {
      type: "spaces.leave",
      spaceId: rawId,
      status: String(status),
      started,
      detail: "leave failed",
    });
    return mcpToolResult(input.request.id, {
      error: status === 400 ? "invalid_space_id" : "space_helper_error",
      error_description: friendlySpaceActionError((err as Error).message),
    }, true);
  }
}

function mcpToolResult(
  id: JsonRpcId,
  value: unknown,
  isError = false,
): JsonRpcResponse {
  return {
    jsonrpc: "2.0",
    id,
    result: {
      content: [
        {
          type: "text",
          text: typeof value === "string" ? value : JSON.stringify(value),
        },
      ],
      isError,
    },
  };
}

async function record(
  input: {
    audit: AuditLogger;
    userId: string;
    sessionId: string;
    mcpSessionId: string;
    request: JsonRpcRequest;
  },
  event: {
    type: "spaces.join" | "spaces.leave";
    spaceId: string | null;
    status: string;
    started: number;
    detail?: string;
  },
): Promise<void> {
  await input.audit.record({
    ts: Date.now(),
    userId: input.userId,
    sessionId: input.sessionId,
    mcpSessionId: input.mcpSessionId,
    type: event.type,
    actionClass: "write",
    method: "tools/call",
    toolName: extractToolName(input.request.params),
    spaceId: event.spaceId,
    status: event.status,
    latencyMs: Date.now() - event.started,
    detail: event.detail ?? null,
  });
}
