import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { describe, it } from "node:test";
import { pin } from "../scripts/pin-model.ts";
import {
  CLAP_MANIFEST,
  MODEL_MANIFEST,
  MOONSHINE_MANIFEST,
  WHISPER_MANIFEST,
  WHISPER_TURBO_MANIFEST,
  type ModelManifest,
} from "../src/model-manifest.ts";

describe("pin-model", () => {
  for (const [name, manifest] of [
    ["siglip2", MODEL_MANIFEST],
    ["clap", CLAP_MANIFEST],
    ["whisper", WHISPER_MANIFEST],
    ["whisper-large-v3-turbo", WHISPER_TURBO_MANIFEST],
    ["moonshine-base", MOONSHINE_MANIFEST],
  ] as [string, ModelManifest][]) {
    it(`${name}: resolves the new revision and records each file's sha256 and byte length`, async () => {
      const sha = "b".repeat(40);
      const lfsOid = (path: string) => createHash("sha256").update(`lfs ${path}`).digest("hex");
      const body = (path: string) => Buffer.from(`bytes of ${path}`);
      const urls: string[] = [];
      const fake = (async (input: string | URL | Request) => {
        const url = String(input);
        urls.push(url);
        if (url === `${manifest.primaryBase}/api/models/${manifest.repo}`) {
          return Response.json({ sha });
        }
        if (
          url === `${manifest.primaryBase}/api/models/${manifest.repo}/tree/${sha}?recursive=true`
        ) {
          return Response.json(
            manifest.files.map((f) =>
              f.path.endsWith(".onnx")
                ? { type: "file", path: f.path, lfs: { oid: lfsOid(f.path), size: 1234 } }
                : { type: "file", path: f.path, lfs: null },
            ),
          );
        }
        const prefix = `${manifest.primaryBase}/${manifest.repo}/resolve/${sha}/`;
        assert.ok(url.startsWith(prefix), url);
        return new Response(body(url.slice(prefix.length)));
      }) as typeof fetch;
      const pinned = await pin(manifest, fake);
      assert.equal(pinned.revision, sha);
      for (const f of pinned.files) {
        if (f.path.endsWith(".onnx")) {
          assert.equal(f.sha256, lfsOid(f.path));
          assert.equal(f.bytes, 1234);
        } else {
          assert.equal(f.sha256, createHash("sha256").update(body(f.path)).digest("hex"));
          assert.equal(f.bytes, body(f.path).length);
        }
      }
      const plain = manifest.files.filter((f) => !f.path.endsWith(".onnx")).length;
      assert.equal(urls.length, plain + 2);
    });

    it(`${name}: refuses a manifest file missing from the tree`, async () => {
      const fake = (async (input: string | URL | Request) =>
        String(input).includes("/tree/")
          ? Response.json([])
          : Response.json({ sha: "b".repeat(40) })) as typeof fetch;
      await assert.rejects(pin(manifest, fake), /not in/);
    });
  }
});
