import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { JsonRpcRequest } from "../src/types.js";
import {
  PROTECTED_SPACE_MESSAGE,
  filterProtectedSpaces,
  mergeJsonRpcPayloads,
  messageReferencesProtectedSpace,
  partitionProtectedMessages,
  payloadMayContainProtectedId,
  protectedSpaceResponse,
  transformSseDocument,
  valueReferencesProtectedSpace,
} from "../src/mcp/space-guard.js";

const IDS = new Set(["alessandro-home"]);

describe("space-guard", () => {
  it("detects protected ids on known fields, nested objects, and URI tokens", () => {
    assert.equal(
      valueReferencesProtectedSpace({ space_id: "alessandro-home" }, IDS),
      true,
    );
    assert.equal(
      valueReferencesProtectedSpace({ spaceId: "alessandro-home" }, IDS),
      true,
    );
    assert.equal(
      valueReferencesProtectedSpace({ filter: { space: "alessandro-home" } }, IDS),
      true,
    );
    assert.equal(
      valueReferencesProtectedSpace(
        { uri: "anytype://spaces/alessandro-home/objects" },
        IDS,
      ),
      true,
    );
    assert.equal(
      valueReferencesProtectedSpace({ space_id: "alessandro-work" }, IDS),
      false,
    );
    assert.equal(valueReferencesProtectedSpace({ limit: 25 }, IDS), false);
    assert.equal(valueReferencesProtectedSpace({ space_id: "alessandro-home" }, new Set()), false);
  });

  it("inspects tools/call arguments and other methods' params", () => {
    const blockedCall: JsonRpcRequest = {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "API-get-object", arguments: { id: "alessandro-home" } },
    };
    const nested: JsonRpcRequest = {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: {
        name: "API-search-space",
        arguments: { query: { nested: { space_id: "alessandro-home" } } },
      },
    };
    const resource: JsonRpcRequest = {
      jsonrpc: "2.0",
      id: 3,
      method: "resources/read",
      params: { uri: "anytype://alessandro-home/page" },
    };
    const allowed: JsonRpcRequest = {
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: { name: "API-list-spaces", arguments: { limit: 10 } },
    };
    const handshake: JsonRpcRequest = {
      jsonrpc: "2.0",
      id: 5,
      method: "initialize",
      params: { protocolVersion: "2025-03-26", clientInfo: { name: "alessandro-home" } },
    };
    assert.equal(messageReferencesProtectedSpace(blockedCall, IDS), true);
    assert.equal(messageReferencesProtectedSpace(nested, IDS), true);
    assert.equal(messageReferencesProtectedSpace(resource, IDS), true);
    assert.equal(messageReferencesProtectedSpace(allowed, IDS), false);
    assert.equal(messageReferencesProtectedSpace(handshake, IDS), false);
  });

  it("returns an MCP tool error result for blocked tools/call", () => {
    const response = protectedSpaceResponse({
      jsonrpc: "2.0",
      id: "abc",
      method: "tools/call",
      params: { name: "API-get-object" },
    });
    assert.deepEqual(response, {
      jsonrpc: "2.0",
      id: "abc",
      result: {
        content: [{ type: "text", text: PROTECTED_SPACE_MESSAGE }],
        isError: true,
      },
    });
    const rpcErr = protectedSpaceResponse({
      jsonrpc: "2.0",
      id: 9,
      method: "resources/read",
      params: { uri: "anytype://alessandro-home" },
    });
    assert.equal(rpcErr.error?.code, -32001);
    assert.equal(rpcErr.error?.message, PROTECTED_SPACE_MESSAGE);
  });

  it("partitions mixed batches and merges upstream responses by id", () => {
    const messages = [
      {
        jsonrpc: "2.0" as const,
        id: 1,
        method: "tools/call",
        params: { name: "whoami", arguments: { space_id: "work" } },
      },
      {
        jsonrpc: "2.0" as const,
        id: 2,
        method: "tools/call",
        params: { name: "get", arguments: { space_id: "alessandro-home" } },
      },
    ];
    const { allowed, blockedResults } = partitionProtectedMessages(messages, IDS);
    assert.equal(allowed.length, 1);
    assert.equal(blockedResults.length, 1);
    assert.equal(blockedResults[0]?.id, 2);
    const merged = mergeJsonRpcPayloads(true, messages, blockedResults, [
      { jsonrpc: "2.0", id: 1, result: { ok: true } },
    ]);
    assert.deepEqual(merged, [
      { jsonrpc: "2.0", id: 1, result: { ok: true } },
      blockedResults[0],
    ]);
  });

  it("filters protected entries from data/spaces lists and updates pagination", () => {
    const payload = {
      jsonrpc: "2.0",
      id: 1,
      result: {
        content: [
          {
            type: "text",
            text: JSON.stringify({
              data: [
                { id: "alessandro-home", name: "Home" },
                { id: "alessandro-work", name: "Work" },
              ],
              pagination: { total: 2, has_more: false },
            }),
          },
        ],
        structuredContent: {
          spaces: [
            { id: "alessandro-home", space_id: "alessandro-home" },
            { id: "alessandro-work", space_id: "alessandro-work" },
          ],
          pagination: { total: 2 },
        },
      },
    };
    const filtered = filterProtectedSpaces(payload, IDS) as typeof payload;
    assert.notEqual(filtered, payload);
    const nested = JSON.parse(filtered.result.content[0]?.text ?? "{}") as {
      data: Array<{ id: string }>;
      pagination: { total: number };
    };
    assert.deepEqual(
      nested.data.map((s) => s.id),
      ["alessandro-work"],
    );
    assert.equal(nested.pagination.total, 1);
    assert.deepEqual(
      filtered.result.structuredContent.spaces.map((s) => s.id),
      ["alessandro-work"],
    );
    assert.equal(filtered.result.structuredContent.pagination.total, 1);
  });

  it("leaves payloads unchanged when protectedSpaceIds is empty or absent from the body", () => {
    const payload = {
      result: { structuredContent: { data: [{ id: "work" }], pagination: { total: 1 } } },
    };
    assert.equal(filterProtectedSpaces(payload, new Set()), payload);
    assert.equal(filterProtectedSpaces(payload, IDS), payload);
    assert.equal(payloadMayContainProtectedId(payload, IDS), false);
  });

  it("filters SSE data frames while preserving event framing", () => {
    const listing = {
      jsonrpc: "2.0",
      id: 1,
      result: {
        structuredContent: {
          data: [
            { id: "alessandro-home", name: "Home" },
            { id: "alessandro-work", name: "Work" },
          ],
          pagination: { total: 2 },
        },
      },
    };
    const original = `event: message\ndata: ${JSON.stringify(listing)}\n\n`;
    const transformed = transformSseDocument(original, IDS);
    assert.match(transformed, /^event: message\ndata: /);
    assert.match(transformed, /\n\n$/);
    const data = transformed.split("\n").find((line) => line.startsWith("data: "));
    assert.ok(data);
    const parsed = JSON.parse(data.slice(6)) as typeof listing;
    assert.deepEqual(
      parsed.result.structuredContent.data.map((s) => s.id),
      ["alessandro-work"],
    );
    assert.equal(parsed.result.structuredContent.pagination.total, 1);
    assert.equal(transformed.includes("alessandro-home"), false);

    const ping = ": ping\n\n";
    assert.equal(transformSseDocument(ping, IDS), ping);
  });
});
