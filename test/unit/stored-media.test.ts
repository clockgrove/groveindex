import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { LocalIndex } from "../../src/local.ts";
import { ScriptedEmbedder } from "../../src/scripted.ts";
import type { Source } from "../../src/source.ts";
import { syncSource } from "../../src/sync-source.ts";
import { cleanup, tempDir } from "../helpers/fixture.ts";

const counts = new Map([
  ["short", 60],
  ["long", 1001],
]);
const ids = [...counts.keys(), "still"];
const source: Source = {
  async list() {
    return ids.map((id) => ({ id, path: id, uri: "doc://" + id, version: "1" }));
  },
  async load({ id }) {
    const sounds = Array.from({ length: counts.get(id) ?? 0 }, (_, i) => ({
      view: "audio-" + i,
      kind: "audio" as const,
      audio: Buffer.from("sound"),
      anchor: { startS: i, endS: i + 1 },
    }));
    const picture = {
      view: "picture",
      image: Buffer.from(id === "still" ? "blue lake" : "red lantern"),
    };
    return { bytes: new Uint8Array(), sha256: id, views: [...sounds, picture] };
  },
};

for (const kind of ["memory", "folder"]) {
  describe(`pictures after sound passages in the ${kind} store`, () => {
    let index: LocalIndex;
    let dir: string;
    before(async () => {
      dir = await tempDir("stored-media");
      index = await LocalIndex.open({
        dir,
        ...(kind === "memory" && { store: { memory: true } }),
        fields: {},
        embedder: new ScriptedEmbedder(64),
      });
      await syncSource(index, source);
    });
    after(async () => {
      await index.close();
      await cleanup(dir);
    });

    it("includes both pictures in outliers", async () => {
      const result = await index.outliers({ ids });
      assert.equal(result.members, 3);
      assert.deepEqual(
        result.ranking.map((r) => r.id),
        ["still", "long", "short"],
      );
    });

    for (const [id, count] of counts) {
      it(`finds the matching picture by id after ${count} sound passages`, async () => {
        const { hits } = await index.find({ like: { id } });
        assert.equal(hits.find((hit) => hit.id !== id)?.id, id === "short" ? "long" : "short");
      });
    }
  });
}
