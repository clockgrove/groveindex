import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { describe, it } from "node:test";
import { pin } from "../scripts/pin-model.ts";
import { MODEL_MANIFEST } from "../src/model-manifest.ts";

describe("pin-model", () => {
  it("resolves the new revision and records each file's sha256 and byte length", async () => {
    const sha = "b".repeat(40);
    const body = (path: string) => Buffer.from(`bytes of ${path}`);
    const urls: string[] = [];
    const fake = (async (input: string | URL | Request) => {
      const url = String(input);
      urls.push(url);
      if (url === `${MODEL_MANIFEST.primaryBase}/api/models/${MODEL_MANIFEST.repo}`) {
        return Response.json({ sha });
      }
      const prefix = `${MODEL_MANIFEST.primaryBase}/${MODEL_MANIFEST.repo}/resolve/${sha}/`;
      assert.ok(url.startsWith(prefix), url);
      return new Response(body(url.slice(prefix.length)));
    }) as typeof fetch;
    const pinned = await pin(MODEL_MANIFEST, fake);
    assert.equal(pinned.revision, sha);
    for (const f of pinned.files) {
      assert.equal(f.sha256, createHash("sha256").update(body(f.path)).digest("hex"));
      assert.equal(f.bytes, body(f.path).length);
    }
    assert.equal(urls.length, MODEL_MANIFEST.files.length + 1);
  });
});
