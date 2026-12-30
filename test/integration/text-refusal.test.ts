import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { GroveIndexClient } from "../../src/client.ts";
import { waitForJob } from "../../src/portable.ts";
import { FULL_IMAGE } from "../../src/serve-settings.ts";
import { closeIndex, indexFolder, indexWeb, openSurfaceIndex } from "../../src/surface.ts";
import { bearer } from "../helpers/access.ts";
import { cleanupLast, tempDir } from "../helpers/fixture.ts";
import { serveCli } from "../helpers/serve.ts";

import { LocalIndex } from "../../src/local.ts";
import { FOLDER_FIELDS } from "../../src/folder.ts";
import { CHARACTERS } from "../../src/passages.ts";
import { ScriptedEmbedder } from "../../src/scripted.ts";
import { mediaLayout } from "../../src/text-image.ts";
import { sha256Hex } from "../../src/source.ts";
import { PNG } from "../helpers/hosted.ts";

const logo = Buffer.from(PNG).toString("base64");
const picture = "data:image/png;base64," + logo;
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

test("text image keeps words and reports embedded pictures in puts and sync", async (t) => {
  const dir = await tempDir("text-mixed");
  cleanupLast(t, dir);
  const url = await serveCli(t, ["--index", dir], { GROVEINDEX_VARIANT: "text" });
  const client = new GroveIndexClient({ url, key: bearer });
  const put = await client.put({ id: "letter", markdown: "# Harbour\n\n![logo](" + picture + ")" });
  assert.ok(!("job" in put));
  assert.deepEqual(put.unread, [{ id: "letter", ...refusal }]);
  assert.deepEqual(put.writtenIds, ["letter"]);
  const text = "orchard";
  const synced = await client.sync({
    documents: [
      {
        id: "mixed",
        uri: "mixed",
        version: "1",
        content: {
          sha256: sha256Hex("mixed"),
          views: [
            { kind: "text", view: "body", text, sha256: sha256Hex(text) },
            { kind: "image", view: "logo", image: logo, sha256: sha256Hex(PNG) },
          ],
        },
      },
    ],
  });
  assert.deepEqual(synced.unread, [{ id: "mixed", ...refusal }]);
  if ("job" in synced)
    assert.equal(
      (await waitForJob(client, synced.job, { signal: AbortSignal.timeout(15000) })).committed,
      1,
    );
  const refused = await client.sync({
    documents: [
      {
        id: "mixed",
        uri: "mixed",
        version: "2",
        content: {
          sha256: sha256Hex(PNG),
          views: [{ kind: "image", view: "logo", image: logo, sha256: sha256Hex(PNG) }],
        },
      },
    ],
  });
  assert.deepEqual(refused.unread, [{ id: "mixed", ...refusal }]);
  assert.ok(!("job" in refused));
  assert.equal(refused.written, 0);
  for (const [words, id] of [
    ["harbour", "letter"],
    [text, "mixed"],
  ] as const)
    assert.equal((await client.find({ words, mode: "keyword" })).hits[0]?.id, id);
});

test("folder indexing keeps text beside embedded and standalone pictures with the text image layout", async (t) => {
  const dir = await tempDir("text-folder");
  cleanupLast(t, dir);
  const old = process.env.GROVEINDEX_VARIANT;
  process.env.GROVEINDEX_VARIANT = "text";
  t.after(() => {
    if (old === undefined) delete process.env.GROVEINDEX_VARIANT;
    else process.env.GROVEINDEX_VARIANT = old;
  });
  const index = await LocalIndex.open({
    dir: join(dir, ".gidx"),
    fields: FOLDER_FIELDS,
    embedder: mediaLayout("image"),
    spaces: [
      Object.assign(new ScriptedEmbedder(768, { inputs: ["text"] }), { passageModel: CHARACTERS }),
      mediaLayout("audio"),
    ],
  });
  t.after(() => index.close());
  await writeFile(join(dir, "picture.png"), PNG);
  await writeFile(join(dir, "note.md"), "violet");
  await writeFile(join(dir, "letter.html"), `<p>lantern</p><img src="${picture}">`);
  const saved = await indexFolder(index, dir, { state: join(dir, ".state") });
  assert.equal(saved.embeddedImages, 0);
  assert.deepEqual(
    saved.unread
      ?.map(({ id, code, message }) => ({ id, code, message }))
      .sort((a, b) => a.id.localeCompare(b.id)),
    ["letter.html", "picture.png"].map((id) => ({ id, ...refusal })),
  );
  for (const [words, id] of [
    ["violet", "note.md"],
    ["lantern", "letter.html"],
  ] as const)
    assert.equal((await index.find({ words, mode: "keyword" })).hits[0]?.id, id);
});
