import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, it } from "node:test";
import { authorizePage } from "../src/ui/html.js";

describe("authorize consent layout", () => {
  it("places Allow and Deny in a shared centered actions row", () => {
    const html = authorizePage({
      clientId: "mcp-client",
      redirectUri: "http://127.0.0.1:1/cb",
      query: "client_id=mcp-client",
      userId: "alessandro",
    });
    const match = html.match(/<div class="consent-actions">([\s\S]*?)<\/div>/);
    assert.ok(match, "consent-actions wrapper missing");
    const row = match[1] ?? "";
    const allowAt = row.indexOf(">Allow<");
    const denyAt = row.indexOf(">Deny<");
    assert.ok(allowAt >= 0, "Allow button missing from consent row");
    assert.ok(denyAt >= 0, "Deny button missing from consent row");
    assert.ok(allowAt < denyAt, "Allow should precede Deny");
    assert.match(row, /name="consent" value="allow"/);
    assert.match(row, /name="consent" value="deny"/);
  });

  it("styles the consent actions as a wrapping centered flex row", async () => {
    const css = await readFile(join(process.cwd(), "public/assets/app.css"), "utf8");
    const block = css.match(/\.consent-actions\s*\{[^}]+\}/)?.[0];
    assert.ok(block, ".consent-actions rule missing");
    assert.match(block, /display:\s*flex/);
    assert.match(block, /flex-wrap:\s*wrap/);
    assert.match(block, /justify-content:\s*center/);
  });
});
