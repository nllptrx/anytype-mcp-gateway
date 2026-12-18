import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  fetchLiveAccount,
  LIVE_ICON_MAX_BYTES,
  validateLiveIcon,
} from "../src/profiles/upstream.js";
import {
  listen,
  login,
  PNG_1x1,
  pngOfSize,
  readReq,
  startMockHelper,
  startMockMcp,
  startTestEnv,
  type TestEnv,
} from "./helpers.js";

const ICON_ID = "bafybeibt75ugvooog2csy63gj7aosjmpdgdxq6k77stcd5mqvdbfq6snbe";

describe("live avatar via space-helper", { concurrency: false }, () => {
  it("fetches the real avatar bytes from the space-helper when MCP only returns a path", async () => {
    const mcp = await startMockMcp("alessandro");
    const helper = await startMockHelper("alessandro");
    try {
      const avatar = pngOfSize(4096);
      mcp.profile = { name: "Alessandro Ferrari", icon_image: ICON_ID, iconBytes: avatar, downloadReturnsPath: true };
      helper.files.set("alessandro-home/" + ICON_ID, { data: avatar, mime: "image/png" });
      const account = await fetchLiveAccount({
        passwordHash: "x",
        backend: { type: "http", url: mcp.url },
        spaceControl: { url: helper.url, token: helper.token },
      });
      assert.equal(account.ok, true);
      assert.equal(account.name, "Alessandro Ferrari");
      assert.ok(account.icon);
      assert.equal(account.icon.mime, "image/png");
      assert.ok(account.icon.data.equals(avatar));
      assert.deepEqual(helper.fileRequests, ["alessandro-home/" + ICON_ID]);
    } finally {
      await mcp.close();
      await helper.close();
    }
  });

  it("falls back to no avatar when the helper fails, has no file, or is not configured", async () => {
    const mcp = await startMockMcp("alessandro");
    const helper = await startMockHelper("alessandro");
    try {
      mcp.profile = { name: "Neat Cookie", icon_image: ICON_ID, iconBytes: pngOfSize(80), downloadReturnsPath: true };
      helper.fileMode = "error";
      const failed = await fetchLiveAccount({
        passwordHash: "x",
        backend: { type: "http", url: mcp.url },
        spaceControl: { url: helper.url, token: helper.token },
      });
      assert.equal(failed.ok, true);
      assert.equal(failed.name, "Neat Cookie");
      assert.equal(failed.icon, null);

      helper.fileMode = "ok";
      const missing = await fetchLiveAccount({
        passwordHash: "x",
        backend: { type: "http", url: mcp.url },
        spaceControl: { url: helper.url, token: helper.token },
      });
      assert.equal(missing.icon, null);

      const wrongToken = await fetchLiveAccount({
        passwordHash: "x",
        backend: { type: "http", url: mcp.url },
        spaceControl: { url: helper.url, token: "not-the-helper-token" },
      });
      assert.equal(wrongToken.icon, null);

      const noHelper = await fetchLiveAccount({
        passwordHash: "x",
        backend: { type: "http", url: mcp.url },
      });
      assert.equal(noHelper.ok, true);
      assert.equal(noHelper.name, "Neat Cookie");
      assert.equal(noHelper.icon, null);
    } finally {
      await mcp.close();
      await helper.close();
    }
  });

  it("rejects non-image content types, non-image bytes, and oversized avatars", async () => {
    const mcp = await startMockMcp("alessandro");
    const helper = await startMockHelper("alessandro");
    try {
      mcp.profile = { name: "A", icon_image: ICON_ID, downloadReturnsPath: true };
      const user = {
        passwordHash: "x",
        backend: { type: "http" as const, url: mcp.url },
        spaceControl: { url: helper.url, token: helper.token },
      };
      const key = "alessandro-home/" + ICON_ID;
      helper.files.set(key, { data: PNG_1x1, mime: "text/html" });
      assert.equal((await fetchLiveAccount(user)).icon, null);

      helper.files.set(key, { data: Buffer.from("<html>not an image</html>"), mime: "image/png" });
      assert.equal((await fetchLiveAccount(user)).icon, null);

      const big = Buffer.concat([pngOfSize(80), Buffer.alloc(LIVE_ICON_MAX_BYTES)]);
      helper.files.set(key, { data: big, mime: "image/png" });
      assert.equal((await fetchLiveAccount(user)).icon, null);

      helper.files.set(key, { data: PNG_1x1, mime: "image/png" });
      const ok = await fetchLiveAccount(user);
      assert.equal(ok.icon?.mime, "image/png");
    } finally {
      await mcp.close();
      await helper.close();
    }
  });

  it("does not request traversal-like file ids from the helper", async () => {
    const mcp = await startMockMcp("alessandro");
    const helper = await startMockHelper("alessandro");
    try {
      mcp.profile = { name: "A", icon_image: "../../etc/passwd", downloadReturnsPath: true };
      await fetchLiveAccount({
        passwordHash: "x",
        backend: { type: "http", url: mcp.url },
        spaceControl: { url: helper.url, token: helper.token },
      });
      assert.equal(helper.fileRequests.length, 0);
    } finally {
      await mcp.close();
      await helper.close();
    }
  });

  it("validates live icon content type, magic bytes and size", () => {
    assert.equal(validateLiveIcon(PNG_1x1, "image/png")?.mime, "image/png");
    assert.equal(validateLiveIcon(PNG_1x1, "application/octet-stream")?.mime, "image/png");
    assert.equal(validateLiveIcon(PNG_1x1, null)?.mime, "image/png");
    assert.equal(validateLiveIcon(PNG_1x1, "application/json"), null);
    assert.equal(validateLiveIcon(Buffer.from("plain text not image"), "image/png"), null);
    assert.equal(validateLiveIcon(Buffer.alloc(0), "image/png"), null);
    assert.equal(
      validateLiveIcon(Buffer.concat([PNG_1x1, Buffer.alloc(LIVE_ICON_MAX_BYTES)]), "image/png"),
      null,
    );
  });
});

describe("live avatar served by the gateway", { concurrency: false }, () => {
  let env: TestEnv;
  const avatar = pngOfSize(2048);

  before(async () => {
    env = await startTestEnv();
    env.mcpB.profile = { name: "Live B", icon_image: ICON_ID, iconBytes: avatar, downloadReturnsPath: true };
    env.helperB.files.set("valentina-home/" + ICON_ID, { data: avatar, mime: "image/png" });
  });

  after(async () => {
    await env?.close();
  });

  it("serves the live Anytype avatar from the helper as the default icon", async () => {
    const b = await login(env, "valentina");
    const profile = (await (await fetch(env.url + "/api/bot-profile", { headers: b.headers })).json()) as {
      name: string;
      icon_source: string;
    };
    assert.equal(profile.name, "Live B");
    assert.equal(profile.icon_source, "anytype");
    const icon = await fetch(env.url + "/api/bot-profile/icon", { headers: b.headers });
    assert.equal(icon.status, 200);
    assert.equal(icon.headers.get("content-type"), "image/png");
    assert.ok(Buffer.from(await icon.arrayBuffer()).equals(avatar));
  });
});

describe("space-helper file endpoint", { concurrency: false }, () => {
  const helperToken = "helper-token-for-tests-0123456789";
  const apiKey = "fake-anytype-api-key";
  let api: { url: string; close: () => Promise<void> };
  let helperProc: ChildProcess;
  let helperUrl = "";
  const seenAuth: string[] = [];
  const avatar = pngOfSize(1024);

  async function freePort(): Promise<number> {
    const s = createServer();
    const l = await listen(s);
    const port = Number(new URL(l.url).port);
    await l.close();
    return port;
  }

  before(async () => {
    const apiServer = createServer((req: IncomingMessage, res: ServerResponse) => {
      void readReq(req).then(() => {
        seenAuth.push(String(req.headers.authorization ?? ""));
        const path = (req.url ?? "").split("?")[0] ?? "";
        const m = /^\/v2\/spaces\/([^/]+)\/files\/([^/]+)\/content$/.exec(path);
        if (!m || req.headers.authorization !== "Bearer " + apiKey) {
          res.writeHead(m ? 401 : 404, { "content-type": "application/json" });
          res.end("{}");
          return;
        }
        const file = m[2];
        if (file === "missing") {
          res.writeHead(404, { "content-type": "application/json" });
          res.end("{}");
        } else if (file === "htmlfile") {
          res.writeHead(200, { "content-type": "text/html" });
          res.end("<html></html>");
        } else if (file === "toobig") {
          res.writeHead(200, { "content-type": "image/png" });
          res.end(Buffer.concat([PNG_1x1, Buffer.alloc(LIVE_ICON_MAX_BYTES)]));
        } else {
          res.writeHead(200, { "content-type": "image/png" });
          res.end(avatar);
        }
      });
    });
    api = await listen(apiServer);
    const port = await freePort();
    helperUrl = "http://127.0.0.1:" + port;
    helperProc = spawn(process.execPath, [fileURLToPath(new URL("../space-helper/server.mjs", import.meta.url))], {
      env: {
        ...process.env,
        SPACE_HELPER_TOKEN: helperToken,
        HOST: "127.0.0.1",
        PORT: String(port),
        ANYTYPE_API_BASE_URL: api.url,
        ANYTYPE_API_KEY: apiKey,
      },
      stdio: "ignore",
    });
    for (let i = 0; i < 50; i += 1) {
      try {
        const r = await fetch(helperUrl + "/health");
        if (r.ok) break;
      } catch {
        /* not up yet */
      }
      await new Promise((r) => setTimeout(r, 100));
    }
  });

  after(async () => {
    helperProc?.kill();
    await api?.close();
  });

  const auth = { authorization: "Bearer " + helperToken };

  it("streams image bytes from the local Anytype API using its own API key", async () => {
    const res = await fetch(helperUrl + "/files/m3mbae/" + ICON_ID, { headers: auth });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("content-type"), "image/png");
    assert.ok(Buffer.from(await res.arrayBuffer()).equals(avatar));
    assert.ok(seenAuth.includes("Bearer " + apiKey));
  });

  it("requires the helper token", async () => {
    const res = await fetch(helperUrl + "/files/m3mbae/" + ICON_ID);
    assert.equal(res.status, 401);
  });

  it("maps missing files, non-images and oversized files to errors", async () => {
    assert.equal((await fetch(helperUrl + "/files/m3mbae/missing", { headers: auth })).status, 404);
    assert.equal((await fetch(helperUrl + "/files/m3mbae/htmlfile", { headers: auth })).status, 415);
    assert.equal((await fetch(helperUrl + "/files/m3mbae/toobig", { headers: auth })).status, 413);
  });

  it("rejects invalid references", async () => {
    const res = await fetch(helperUrl + "/files/m3mbae/..%2F..%2Fetc", { headers: auth });
    assert.equal(res.status, 400);
  });
});
