import assert from "node:assert/strict";
import { test } from "node:test";
import { LocalIndex } from "../src/local.ts";
import { ScriptedEmbedder } from "../src/scripted.ts";
import type { Source } from "../src/source.ts";
import { syncSource } from "../src/sync-source.ts";
import { cleanup, tempDir } from "./helpers/fixture.ts";

const source: Source = {
  async list() {
    return ["a", "b", "c"].map((id) => ({ id, uri: `doc://${id}`, path: id, version: "1" }));
  },
  async load({ id }) {
    const bytes = new TextEncoder().encode(id === "b" ? "harbour" : id === "a" ? "forest" : "snow");
    return {
      bytes,
      views:
        id === "c"
          ? [{ view: "photo", kind: "image", image: bytes }]
          : [{ view: "clip", kind: "video", video: bytes }],
    };
  },
};

for (const inputs of [["video"], ["image", "video", "text"]] as const) {
  test(`words find a clip with ${inputs.join(", ")} inputs`, async (t) => {
    const dir = await tempDir("find-video-words");
    const index = await LocalIndex.open({
      dir,
      collection: "clips",
      embedder: new ScriptedEmbedder(64, { inputs }),
      fields: {},
    });
    t.after(async () => {
      await index.close();
      await cleanup(dir);
    });
    await syncSource(index, source);
    const { hits } = await index.find({ words: "harbour" });
    const clip = hits.find((hit) => hit.id === "b");
    assert.equal(clip?.media, "video");
    assert.equal(clip.view, "clip");
    assert.deepEqual(
      clip.signals.map(({ signal, space, rank }) => [signal, space, rank]),
      [["words-video", "scripted", 1]],
    );
    if (inputs.length > 1) assert.equal(hits.find((hit) => hit.id === "c")?.media, "image");
  });
}
