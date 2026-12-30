import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { syncSource } from "../../src/sync-source.ts";
import { FOLDER_FIELDS, folderSource } from "../../src/folder.ts";
import { LocalIndex } from "../../src/local.ts";
import { ScriptedEmbedder } from "../../src/scripted.ts";
import { indexFolder, pendingFolder } from "../../src/surface.ts";
import { cleanup, tempDir } from "../helpers/fixture.ts";

test("sidecars use strings and version declarations and preserve conflicting types", async () => {
  const root = await tempDir("sidecar-types");
  try {
    await writeFile(join(root, "a.txt"), "lamp");
    await writeFile(
      join(root, ".a.txt.public.json"),
      JSON.stringify({
        duration: "short",
        creator: ["Ana", "Sam"],
        tags: ["lamp"],
        release: "1.2",
      }),
    );
    const [doc] = await folderSource(root, {
      sidecarFields: { ...FOLDER_FIELDS, duration: "number", tags: "strings", release: "version" },
    }).list();
    assert.deepEqual(doc?.fields?.tags, ["lamp"]);
    assert.equal(doc?.fields?.release, "1.2");
    assert.deepEqual(doc?.sidecar, { duration: "short", creator: ["Ana", "Sam"] });
  } finally {
    await cleanup(root);
  }
});

test("empty provenance cannot turn a file into a saved poster", async () => {
  const root = await tempDir("sidecar-poster");
  try {
    const dir = join(root, "public", "custom");
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "a.jpg"), "image");
    await writeFile(
      join(dir, ".a.jpg.public.json"),
      JSON.stringify({
        provider: "custom",
        media: "video",
        licence: "",
        attribution: "",
        landing: "",
      }),
    );
    const leftOut: unknown[] = [];
    const [doc] = await folderSource(root, { onLeftOut: (entry) => leftOut.push(entry) }).list();
    assert.equal(doc?.fields?.media, "image");
    assert.deepEqual(leftOut, [
      { id: "public/custom/a.jpg", field: "media", reason: "reserved_field" },
    ]);
  } finally {
    await cleanup(root);
  }
});

test("ordinary metadata resembling saved provenance cannot override media", async () => {
  const root = await tempDir("sidecar-lookalike");
  try {
    const dir = join(root, "public", "custom");
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "a.jpg"), "image");
    const metadata = {
      provider: "custom",
      licence: "by",
      attribution: "Ana",
      landing: "https://example.org/a",
      media: "video",
    };
    for (const json of [
      JSON.stringify(metadata),
      `${JSON.stringify({ ...metadata, tag: "lamp" }, null, 2)}\n`,
    ]) {
      await writeFile(join(dir, ".a.jpg.public.json"), json);
      const leftOut: unknown[] = [];
      const [doc] = await folderSource(root, { onLeftOut: (entry) => leftOut.push(entry) }).list();
      assert.equal(doc?.fields?.media, "image");
      assert.equal(doc?.fields?.attribution, "Ana");
      assert.deepEqual(leftOut, [
        { id: "public/custom/a.jpg", field: "media", reason: "reserved_field" },
      ]);
    }
  } finally {
    await cleanup(root);
  }
});

async function withFolder(
  run: (index: LocalIndex, folder: string, state: string) => Promise<void>,
) {
  const root = await tempDir("sidecar-input");
  const folder = join(root, "library");
  await mkdir(folder);
  await writeFile(join(folder, "a.txt"), "lamp");
  const index = await LocalIndex.open({
    dir: join(root, "index"),
    embedder: new ScriptedEmbedder(16),
    fields: FOLDER_FIELDS,
  });
  try {
    await run(index, folder, root);
  } finally {
    await index.close();
    await cleanup(root);
  }
}

test("indexFolder uses the collection declaration for duration", () =>
  withFolder(async (index, folder, state) => {
    await writeFile(join(folder, ".a.txt.public.json"), '{"duration":120}');
    assert.equal((await indexFolder(index, folder, { state })).written, 1);
    assert.equal((await index.find({ where: "duration>=100" })).hits[0]?.fields.duration, 120);
  }));

test("invalid UTF-8 is reported as invalid JSON and the file stays indexed", () =>
  withFolder(async (index, folder, state) => {
    await writeFile(
      join(folder, ".a.txt.public.json"),
      Buffer.concat([Buffer.from('{"tag":"lam'), Buffer.from([255]), Buffer.from('p"}')]),
    );
    const result = await indexFolder(index, folder, { state });
    assert.deepEqual(result.leftOut, [{ id: "a.txt", reason: "invalid_json" }]);
    const [hit] = (await index.find({ where: "name=a.txt" })).hits;
    assert.equal(hit?.id, "a.txt");
    assert.equal(hit?.fields.tag, undefined);
  }));

test("syncSource reports malformed JSON and invalid fields while indexing both files", () =>
  withFolder(async (index, folder) => {
    await writeFile(join(folder, ".a.txt.public.json"), "{");
    await writeFile(join(folder, "b.txt"), "light");
    await writeFile(join(folder, ".b.txt.public.json"), '{"tag":null}');
    const result = await syncSource(index, folderSource(folder));
    assert.deepEqual(result.leftOut, [
      { id: "a.txt", reason: "invalid_json" },
      { id: "b.txt", field: "tag", reason: "invalid_value" },
    ]);
    const { hits } = await index.find({ where: "ext=txt" });
    assert.deepEqual(hits.map((hit) => hit.fields.name).sort(), ["a.txt", "b.txt"]);
  }));

test("syncSource reports reserved sidecar fields and keeps the filename", () =>
  withFolder(async (index, folder) => {
    await writeFile(join(folder, ".a.txt.public.json"), '{"name":"override"}');
    const result = await syncSource(index, folderSource(folder));
    assert.deepEqual(result.leftOut, [{ id: "a.txt", field: "name", reason: "reserved_field" }]);
    const [hit] = (await index.find({ where: "name=a.txt" })).hits;
    assert.equal(hit?.id, "a.txt");
  }));

test("pendingFolder propagates malformed sidecar errors", () =>
  withFolder(async (index, folder, state) => {
    await writeFile(join(folder, ".a.txt.public.json"), "{");
    await assert.rejects(pendingFolder(index, folder, { state }), { code: "invalid_input" });
  }));

test("unmarked custom metadata in the exact legacy save format cannot override media", async () => {
  const root = await tempDir("sidecar-unmarked");
  try {
    const dir = join(root, "public", "custom");
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "a.jpg"), "image");
    const metadata = {
      provider: "custom",
      licence: "by",
      attribution: "Ana",
      landing: "https://example.org/a",
      media: "video",
    };
    await writeFile(join(dir, ".a.jpg.public.json"), `${JSON.stringify(metadata, null, 2)}\n`);
    const leftOut: unknown[] = [];
    const [doc] = await folderSource(root, { onLeftOut: (entry) => leftOut.push(entry) }).list();
    assert.equal(doc?.fields?.media, "image");
    assert.deepEqual(leftOut, [
      { id: "public/custom/a.jpg", field: "media", reason: "reserved_field" },
    ]);
  } finally {
    await cleanup(root);
  }
});
