import assert from "node:assert/strict";
import { test } from "node:test";
import type { LocalIndex } from "../../src/local.ts";
import { openSurfaceIndex } from "../../src/surface.ts";
import { noBucket } from "../helpers/bucket.ts";
import { cleanupLast, tempDir } from "../helpers/fixture.ts";
import { place } from "../helpers/saved-in-copy.ts";

const SEARCHES = 20;

test("a warm default search makes at most two requests to the bucket, at 1,000 and at 10,000 documents", {
  timeout: 600_000,
  skip: noBucket,
}, async (t) => {
  const { s3, serve } = await place(t, true);
  for (const count of [1_000, 10_000]) {
    // The folder is filled without the bucket, and its server then publishes all of it.
    const dir = await tempDir("warm-search");
    cleanupLast(t, dir);
    const index = (await openSurfaceIndex({
      folder: dir,
      index: dir,
      embedder: "scripted",
    })) as LocalIndex;
    await index.put(
      Array.from({ length: count }, (_, i) => ({
        id: `note-${i}`,
        markdown: `note ${i} is about a ${i % 7 ? "bridge" : "lantern"}`,
      })),
    );
    await index.close();
    const server = await serve([], dir, `copy-${count}`);
    assert.equal((await server.client.status()).documents, count);
    assert.ok(s3.puts.some(({ key }) => key === `copy-${count}/current`));

    const search = async () =>
      assert.ok((await server.client.find({ words: "lantern" })).hits.length > 0);
    await search();
    await server.copyClock("idle");
    const made: number[] = [];
    for (let i = 0; i < SEARCHES; i++) {
      const before = s3.requests.length;
      await search();
      made.push(s3.requests.length - before);
    }
    t.diagnostic(`requests of each search of ${count} documents: ${made.join(", ")}`);
    assert.ok(Math.max(...made) <= 2, `at ${count} documents: ${made.join(", ")}`);
    await server.stop();
  }
});
