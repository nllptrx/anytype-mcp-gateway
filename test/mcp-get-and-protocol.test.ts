import assert from "node:assert/strict";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { listen, login, startTestEnv, type TestEnv } from "./helpers.js";

type AuditLine = {
  type: string;
  status: string;
  mcp_method: string | null;
  detail: string | null;
};

describe("/mcp GET non-SSE forwarding, 2025-06-18 protocol version, and 4xx audit", { concurrency: false }, () => {
  let env: TestEnv;
  let noSseUpstream: { url: string; close: () => Promise<void> };

  before(async () => {
    const server = createServer((req, res) => {
      if (req.method === "GET") {
        const body = JSON.stringify({ error: "method_not_allowed" });
        res.writeHead(405, {
          "content-type": "application/json",
          "content-length": Buffer.byteLength(body).toString(),
        });
        res.end(body);
        return;
      }
      if (req.method === "DELETE") {
        res.writeHead(204);
        res.end();
        return;
      }
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        const msg = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        if (msg.method === "initialize") {
          const out = JSON.stringify({
            jsonrpc: "2.0",
            id: msg.id,
            result: {
              protocolVersion: "2025-03-26",
              capabilities: { tools: {} },
              serverInfo: { name: "NoSseUpstream", version: "1.0.0" },
            },
          });
          res.writeHead(200, {
            "content-type": "application/json",
            "mcp-session-id": "upstream-405-session",
          });
          res.end(out);
          return;
        }
        res.writeHead(202);
        res.end();
      });
    });
    noSseUpstream = await listen(server);
    env = await startTestEnv();
    env.config.users["alessandro"]!.backend = {
      type: "http",
      url: noSseUpstream.url + "/mcp",
    };
  });

  after(async () => {
    await env?.close();
    await noSseUpstream?.close();
  });

  async function auditLines(): Promise<AuditLine[]> {
    const raw = await readFile(join(env.dir, "audit.jsonl"), "utf8").catch(() => "");
    return raw
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l) as AuditLine);
  }

  it("forwards upstream 405 on GET /mcp immediately instead of hanging and audits it", async () => {
    const a = await login(env, "alessandro");
    const init = await fetch(env.url + "/mcp", {
      method: "POST",
      headers: {
        authorization: "Bearer " + a.access,
        accept: "application/json, text/event-stream",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-03-26",
          capabilities: {},
          clientInfo: { name: "test", version: "1.0" },
        },
      }),
    });
    assert.equal(init.status, 200);
    const sid = init.headers.get("mcp-session-id");
    assert.ok(sid);

    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), 3000);
    try {
      const getRes = await fetch(env.url + "/mcp", {
        method: "GET",
        headers: {
          authorization: "Bearer " + a.access,
          accept: "text/event-stream",
          "mcp-session-id": sid,
        },
        signal: ac.signal,
      });
      assert.equal(getRes.status, 405);
      assert.ok(getRes.headers.get("allow")?.includes("POST"));
      const body = (await getRes.json()) as Record<string, unknown>;
      assert.equal(body["error"], "method_not_allowed");
    } finally {
      clearTimeout(timer);
    }

    const lines = await auditLines();
    const match = lines.findLast((l) => l.status === "405" && l.detail === "upstream_get_rejected");
    assert.ok(match, "expected 405 upstream_get_rejected audit entry");
  });

  it("accepts MCP-Protocol-Version 2025-06-18 and audits unsupported versions and bad origins", async () => {
    const a = await login(env, "alessandro");
    const okInit = await fetch(env.url + "/mcp", {
      method: "POST",
      headers: {
        authorization: "Bearer " + a.access,
        accept: "application/json, text/event-stream",
        "content-type": "application/json",
        "mcp-protocol-version": "2025-06-18",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "initialize",
        params: {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "test", version: "1.0" },
        },
      }),
    });
    assert.equal(okInit.status, 200);
    assert.equal(okInit.headers.get("mcp-protocol-version"), "2025-06-18");

    const badVer = await fetch(env.url + "/mcp", {
      method: "POST",
      headers: {
        authorization: "Bearer " + a.access,
        "content-type": "application/json",
        "mcp-protocol-version": "1999-01-01",
      },
      body: "{}",
    });
    assert.equal(badVer.status, 400);

    const badOrigin = await fetch(env.url + "/mcp", {
      method: "POST",
      headers: {
        authorization: "Bearer " + a.access,
        "content-type": "application/json",
        origin: "https://evil.example",
      },
      body: "{}",
    });
    assert.equal(badOrigin.status, 403);

    const lines = await auditLines();
    assert.ok(lines.some((l) => l.status === "400" && l.detail === "unsupported_protocol_version"));
    assert.ok(lines.some((l) => l.status === "403" && l.detail === "forbidden_origin"));
  });
});
