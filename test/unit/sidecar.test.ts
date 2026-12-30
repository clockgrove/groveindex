import assert from "node:assert/strict";
import { test } from "node:test";
import { syncSource } from "../../src/sync-source.ts";
import { LocalIndex } from "../../src/local.ts";
import { ScriptedEmbedder } from "../../src/scripted.ts";
import type { Source } from "../../src/source.ts";
import { cleanup, tempDir } from "../helpers/fixture.ts";

test("sidecar values keep their per-file types across sync and filter before ranking", async () => {
  const dir = await tempDir("sidecar");
  const index = await LocalIndex.open({
    dir,
    embedder: new ScriptedEmbedder(16),
    fields: { name: "string" },
  });
  try {
    const sidecar = { tag: ["lamp", "light"], tempo: 110, active: false };
    const source: Source = {
      async list() {
        return ["a", "b", "c"].map((id) => ({
          id,
          uri: id,
          path: id,
          version: "1",
          fields: { name: id },
          sidecar: id === "a" ? undefined : id === "b" ? { tempo: "110", tag: "lamp" } : sidecar,
        }));
      },
      async load(doc) {
        return { bytes: Buffer.from(doc.id), views: [] };
      },
    };
    await syncSource(index, source);
    const { hits } = await index.find({
      words: "lamp",
      where: ["tag=lamp", "tempo>=100", "active=false", "name=c"],
      limit: 1,
    });
    assert.deepEqual(
      hits.map((h) => h.fields),
      [{ name: "c", ...sidecar }],
    );
    assert.equal(hits[0]?.metadata, undefined);
    assert.equal(hits[0]?.text, "c\nlamp\nlight");
    sidecar.tempo = 90;
    assert.equal((await syncSource(index, source)).written, 1);
    assert.deepEqual((await index.find({ where: "tempo>=100" })).hits, []);
    assert.deepEqual((await index.find({ where: "tag=lamp" })).hits.map((h) => h.id).sort(), [
      "b",
      "c",
    ]);
  } finally {
    await index.close();
    await cleanup(dir);
  }
});

test("find refreshes configured sidecars before resolving the first and subsequent filters", async () => {
  const dir = await tempDir("refresh-sidecar");
  let active = "a";
  const source: Source = {
    async list() {
      return ["a", "b"].map((id) => ({
        id,
        uri: id,
        path: id,
        version: active,
        sidecar: { tag: id === active ? "lamp" : "desk" },
      }));
    },
    async load(doc) {
      return { bytes: Buffer.from(doc.id), views: [] };
    },
  };
  const index = await LocalIndex.open({
    dir,
    embedder: new ScriptedEmbedder(16),
    fields: {},
    source,
  });
  try {
    const lamps = async () => (await index.find({ where: "tag=lamp" })).hits.map((h) => h.id);
    assert.deepEqual(await lamps(), ["a"]);
    active = "b";
    assert.deepEqual(await lamps(), ["b"]);
  } finally {
    await index.close();
    await cleanup(dir);
  }
});

test("filters combine declared columns with sidecar values of other types", async () => {
  const dir = await tempDir("mixed-sidecar");
  const index = await LocalIndex.open({
    dir,
    embedder: new ScriptedEmbedder(16),
    fields: { duration: "number", creator: "string" },
  });
  try {
    const sidecar = { duration: "short", creator: ["Ana", "Sam"] };
    await syncSource(index, {
      async list() {
        return [
          { id: "a", uri: "a", path: "a", version: "1", sidecar },
          { id: "b", uri: "b", path: "b", version: "1", fields: { duration: 120, creator: "Ana" } },
        ];
      },
      async load(doc) {
        return { bytes: Buffer.from(doc.id), views: [] };
      },
    });
    assert.deepEqual(
      (await index.find({ where: ["duration=short", "creator=Sam"] })).hits.map((h) => h.fields),
      [sidecar],
    );
    assert.deepEqual((await index.find({ where: "creator=Ana" })).hits.map((h) => h.id).sort(), [
      "a",
      "b",
    ]);
    assert.deepEqual(
      (await index.find({ where: "duration>=100" })).hits.map((h) => h.id),
      ["b"],
    );
  } finally {
    await index.close();
    await cleanup(dir);
  }
});
