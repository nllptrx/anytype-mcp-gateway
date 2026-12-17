import { isObject } from "../util.js";
import type {
  JsonRpcMessage,
  JsonRpcNotification,
  JsonRpcRequest,
  JsonRpcResponse,
} from "../types.js";

export function isJsonRpcRequest(value: unknown): value is JsonRpcRequest {
  return (
    isObject(value) &&
    value["jsonrpc"] === "2.0" &&
    typeof value["method"] === "string" &&
    "id" in value
  );
}

export function isJsonRpcNotification(value: unknown): value is JsonRpcNotification {
  return (
    isObject(value) &&
    value["jsonrpc"] === "2.0" &&
    typeof value["method"] === "string" &&
    !("id" in value)
  );
}

export function isJsonRpcResponse(value: unknown): value is JsonRpcResponse {
  return (
    isObject(value) &&
    value["jsonrpc"] === "2.0" &&
    "id" in value &&
    ("result" in value || "error" in value) &&
    typeof value["method"] !== "string"
  );
}

export function parseMcpPayload(value: unknown): {
  messages: JsonRpcMessage[];
  hasRequest: boolean;
  onlyNotificationsOrResponses: boolean;
} {
  const list = Array.isArray(value) ? value : [value];
  const messages: JsonRpcMessage[] = [];
  let hasRequest = false;
  let hasOther = false;
  for (const item of list) {
    if (isJsonRpcRequest(item)) {
      messages.push(item);
      hasRequest = true;
    } else if (isJsonRpcNotification(item) || isJsonRpcResponse(item)) {
      messages.push(item);
      hasOther = true;
    } else {
      throw new Error("invalid JSON-RPC message");
    }
  }
  return {
    messages,
    hasRequest,
    onlyNotificationsOrResponses: !hasRequest && hasOther,
  };
}

export function jsonRpcError(
  id: string | number | null,
  code: number,
  message: string,
  data?: unknown,
): JsonRpcResponse {
  return {
    jsonrpc: "2.0",
    id,
    error: data !== undefined ? { code, message, data } : { code, message },
  };
}

export function firstMethod(messages: JsonRpcMessage[]): string | null {
  for (const msg of messages) {
    if ("method" in msg && typeof msg.method === "string") {
      return msg.method;
    }
  }
  return null;
}

export function firstRequest(messages: JsonRpcMessage[]): JsonRpcRequest | null {
  for (const msg of messages) {
    if (isJsonRpcRequest(msg)) {
      return msg;
    }
  }
  return null;
}
