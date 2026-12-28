import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { GroveIndexClient } from "../src/client.ts";
import { waitForJob } from "../src/portable.ts";
import { FULL_IMAGE } from "../src/serve-settings.ts";
import { closeIndex, indexFolder, indexWeb, openSurfaceIndex } from "../src/surface.ts";
import { bearer } from "./helpers/access.ts";
import { cleanupLast, tempDir } from "./helpers/fixture.ts";
import { serveCli } from "./helpers/serve.ts";

const refusal = {
  code: "model_missing",
  message: `The text image has no model for pictures, sound or video and no browser for web pages. Run the full image ${FULL_IMAGE}.`,
};

test("text image refuses media and examples but commits other documents in puts and jobs", async (t) => {
  const dir = await tempDir("text-refusal");
  cleanupLast(t, dir);
  const url = await serveCli(t, ["--index", dir], { GROVEINDEX_VARIANT: "text" });
  const client = new GroveIndexClient({ url, key: bearer });
  const bytes = "YQ==";
  const media = ["image/png", "audio/wav", "video/mp4"].map((mediaType, i) => ({
    id: `media-${i}`,
    mediaType,
    bytes,
  }));
  for (const doc of media) await assert.rejects(client.put(doc), refusal);
  for (const like of [{ image: bytes }, { audio: bytes }])
    await assert.rejects(client.find({ like }), refusal);
  const result = await client.put([...media, { id: "note", markdown: "lantern" }]);
  assert.ok(!("job" in result));
  assert.deepEqual(result.writtenIds, ["note"]);
  assert.deepEqual(
    result.unread,
    media.map(({ id }) => ({ id, ...refusal })),
  );
  const job = await client.submit({ documents: [...media, { id: "other", markdown: "violet" }] });
  const done = await waitForJob(client, job.job, { signal: AbortSignal.timeout(15000) });
  assert.equal(done.committed, 1);
  assert.equal(done.failed, 3);
  assert.equal(done.errors.length, 3);
  for (const { error } of done.errors) assert.deepEqual(error, refusal);
  assert.equal((await client.find({ words: "violet", mode: "keyword" })).hits[0]?.id, "other");
});

test("a page needing local capture names the full image before opening a browser", async (t) => {
  const dir = await tempDir("text-page");
  cleanupLast(t, dir);
  const old = process.env.GROVEINDEX_VARIANT;
  process.env.GROVEINDEX_VARIANT = "text";
  t.after(() => {
    if (old === undefined) delete process.env.GROVEINDEX_VARIANT;
    else process.env.GROVEINDEX_VARIANT = old;
  });
  const index = await openSurfaceIndex({ folder: dir, embedder: "scripted" });
  t.after(() => closeIndex(index));
  await writeFile(join(dir, "picture.png"), "unused");
  await writeFile(join(dir, "note.md"), "violet");
  const saved = await indexFolder(index, dir, { state: join(dir, ".state") });
  assert.deepEqual(
    saved.unread?.map(({ id, code, message }) => ({ id, code, message })),
    [{ id: "picture.png", ...refusal }],
  );
  assert.equal((await index.find({ words: "violet", mode: "keyword" })).hits[0]?.id, "note.md");
  await assert.rejects(
    indexWeb(index, { urls: ["http://127.0.0.1:1/"], state: dir, ignoreRobots: true }),
    refusal,
  );
});
