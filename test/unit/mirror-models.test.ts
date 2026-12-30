import assert from "node:assert/strict";
import { test } from "node:test";
import { compareMirror } from "../../scripts/mirror-models.ts";
import { TEXT_MANIFEST } from "../../src/model-manifest.ts";

test("the mirror check names files that are missing or differ", () => {
  const assets = TEXT_MANIFEST.files.map((file) => ({
    name: file.path.replaceAll("/", "__"),
    size: file.bytes,
    digest: `sha256:${file.sha256}`,
  }));
  assert.deepEqual(compareMirror(TEXT_MANIFEST, assets), { missing: [], different: [] });
  const [first, second] = TEXT_MANIFEST.files;
  const changed = [{ ...assets[1]!, digest: `sha256:${"0".repeat(64)}` }, ...assets.slice(2)];
  assert.deepEqual(compareMirror(TEXT_MANIFEST, changed), {
    missing: [first],
    different: [second],
  });
});
