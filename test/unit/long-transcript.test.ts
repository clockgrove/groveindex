import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { LocalIndex } from "../../src/local.ts";
import { ScriptedEmbedder } from "../../src/scripted.ts";
import type { Source } from "../../src/source.ts";
import { syncSource } from "../../src/sync-source.ts";
import { cleanup, tempDir } from "../helpers/fixture.ts";

const videos = new Map([
  ["short", 60],
  ["long", 1100],
]);
const ids = [...videos.keys(), "still"];
const source: Source = {
  async list() {
    return ids.map((id) => ({ id, path: id, uri: "doc://" + id, version: "1" }));
  },
  async load({ id }) {
    const segments = Array.from({ length: videos.get(id) ?? 0 }, (_, i) => ({
      view: "segment-" + i,
      kind: "transcript" as const,
      anchor: { startS: i, endS: i + 1 },
      text: "spoken words " + i,
    }));
    // Put the frame after the transcript in view order.
    const frame = {
      view: "still",
      image: Buffer.from(id === "still" ? "blue lake" : "red lantern"),
    };
    return { bytes: new Uint8Array(), sha256: id, views: [...segments, frame] };
  },
};

describe("stored media with long video transcripts", () => {
  let index: LocalIndex;
  let dir: string;
  before(async () => {
    dir = await tempDir("long-transcript");
    index = await LocalIndex.open({ dir, fields: {}, embedder: new ScriptedEmbedder(64) });
    await syncSource(index, source);
  });
  after(async () => {
    await index.close();
    await cleanup(dir);
  });

  it("ranks both videos as outliers alongside the still", async () => {
    const result = await index.outliers({ ids });
    assert.equal(result.members, 3);
    assert.deepEqual(
      result.ranking.map((r) => r.id),
      ["still", "long", "short"],
    );
  });

  for (const [id, count] of videos) {
    it(`finds the other video by example with ${count} segments`, async () => {
      const { hits } = await index.find({ like: { id } });
      assert.equal(hits.find((hit) => hit.id !== id)?.id, id === "short" ? "long" : "short");
    });
  }

  it("requests only picture and sound rows for outliers and examples", async (t) => {
    const store = index.lanceStore;
    assert.ok(store);
    const query = t.mock.method(store, "query");
    await index.outliers({ ids: ["short"] });
    await index.exampleVector({ id: "long" });
    const reads = query.mock.calls.map((call) => call.arguments[0]).filter((q) => q.vectors);
    assert.deepEqual(
      reads.map((q) => q.kinds),
      [
        ["image", "audio"],
        ["image", "audio"],
      ],
    );
  });
});
