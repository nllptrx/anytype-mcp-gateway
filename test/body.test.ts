import assert from "node:assert/strict";
import { createServer, request as httpRequest, type IncomingMessage } from "node:http";
import { describe, it } from "node:test";
import { BodyLimitError, readBody } from "../src/http/body.js";
import { listen } from "./helpers.js";

describe("readBody", () => {
  it("returns HTTP 413 without resetting the socket when the body exceeds maxBytes", async () => {
    let socketWritableOnReject: boolean | undefined;
    let socketDestroyedOnReject: boolean | undefined;
    const server = createServer((req, res) => {
      void (async () => {
        try {
          const buf = await readBody(req, 1024);
          res.writeHead(200, { "content-type": "text/plain" });
          res.end(String(buf.length));
        } catch (err) {
          socketWritableOnReject = req.socket.writable;
          socketDestroyedOnReject = req.socket.destroyed;
          const status = err instanceof BodyLimitError ? 413 : 400;
          res.writeHead(status, {
            "content-type": "application/json",
            connection: "close",
          });
          res.end(JSON.stringify({ error: "payload_too_large" }));
        }
      })();
    });
    const { url, close } = await listen(server);
    try {
      const payload = Buffer.alloc(8192, 97);
      const result = await new Promise<{
        status: number;
        headers: IncomingMessage["headers"];
        body: string;
      }>((resolve, reject) => {
        const addr = new URL(url);
        const req = httpRequest(
          {
            hostname: addr.hostname,
            port: addr.port,
            path: "/",
            method: "POST",
            headers: {
              "content-type": "application/octet-stream",
              "content-length": payload.length,
            },
          },
          (res) => {
            const chunks: Buffer[] = [];
            res.on("data", (chunk) =>
              chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)),
            );
            res.on("end", () =>
              resolve({
                status: res.statusCode ?? 0,
                headers: res.headers,
                body: Buffer.concat(chunks).toString("utf8"),
              }),
            );
            res.on("error", reject);
          },
        );
        req.on("error", reject);
        req.end(payload);
      });
      assert.equal(result.status, 413);
      assert.equal(result.headers["connection"], "close");
      assert.equal(JSON.parse(result.body).error, "payload_too_large");
      assert.equal(socketWritableOnReject, true);
      assert.equal(socketDestroyedOnReject, false);
    } finally {
      await close();
    }
  });
});
