import assert from "node:assert/strict";
import { test } from "node:test";
import { syncSource } from "../src/contract.ts";
import { LocalIndex } from "../src/local.ts";
import { ScriptedEmbedder } from "../src/scripted.ts";
import type { Source } from "../src/source.ts";
import { cleanup, tempDir } from "./helpers/fixture.ts";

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
    index.close();
    await cleanup(dir);
  }
});
