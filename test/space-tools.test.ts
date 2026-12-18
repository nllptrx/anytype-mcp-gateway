import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  GATEWAY_SPACE_TOOLS,
  JOIN_SPACE_TOOL,
  LEAVE_SPACE_TOOL,
  injectGatewaySpaceTools,
  inviteUrlFromArgs,
  isGatewaySpaceToolName,
  spaceIdFromArgs,
  splitGatewaySpaceToolCalls,
} from "../src/mcp/space-tools.js";

describe("space-tools", () => {
  it("parses invite_url aliases and space_id aliases", () => {
    assert.equal(
      inviteUrlFromArgs({ invite_url: "https://invite.example.com/cid#key" }),
      "https://invite.example.com/cid#key",
    );
    assert.equal(
      inviteUrlFromArgs({ inviteUrl: "anytype://invite/?cid=abc&key=def" }),
      "anytype://invite/?cid=abc&key=def",
    );
    assert.equal(inviteUrlFromArgs({ url: "https://invite.example.com/cid#key" }), "https://invite.example.com/cid#key");
    assert.equal(inviteUrlFromArgs({}), null);
    assert.equal(spaceIdFromArgs({ space_id: "bafyreispaceid01" }), "bafyreispaceid01");
    assert.equal(spaceIdFromArgs({ spaceId: "bafyreispaceid01" }), "bafyreispaceid01");
    assert.equal(spaceIdFromArgs({ id: "nope" }), null);
  });

  it("splits gateway tool calls out of a mixed batch", () => {
    const { gatewayRequests, rest } = splitGatewaySpaceToolCalls([
      { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} },
      {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: JOIN_SPACE_TOOL, arguments: { invite_url: "x" } },
      },
      {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "whoami_alessandro", arguments: {} },
      },
      {
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: { name: LEAVE_SPACE_TOOL, arguments: { space_id: "abc" } },
      },
    ]);
    assert.equal(gatewayRequests.length, 2);
    assert.equal(rest.length, 2);
    assert.equal(isGatewaySpaceToolName(JOIN_SPACE_TOOL), true);
    assert.equal(isGatewaySpaceToolName("API-list-spaces"), false);
  });

  it("appends gateway tools to tools/list without duplicating names", () => {
    const payload = {
      jsonrpc: "2.0",
      id: 1,
      result: { tools: [{ name: "whoami_alessandro", description: "x", inputSchema: { type: "object" } }] },
    };
    const injected = injectGatewaySpaceTools(payload) as typeof payload;
    assert.deepEqual(
      injected.result.tools.map((t) => t.name),
      ["whoami_alessandro", "API-join-space", "API-leave-space"],
    );
    const again = injectGatewaySpaceTools(injected);
    assert.equal(again, injected);

    const already = {
      jsonrpc: "2.0",
      id: 2,
      result: { tools: [...GATEWAY_SPACE_TOOLS] },
    };
    assert.equal(injectGatewaySpaceTools(already), already);
  });
});
