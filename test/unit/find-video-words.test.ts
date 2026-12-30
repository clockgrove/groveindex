import assert from "node:assert/strict";
import { test } from "node:test";
import { LocalIndex } from "../../src/local.ts";
import { mixByScores } from "../../src/mix.ts";
import { ScriptedEmbedder } from "../../src/scripted.ts";
import type { Source } from "../../src/source.ts";
import { syncSource } from "../../src/sync-source.ts";
import { cleanup, tempDir } from "../helpers/fixture.ts";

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

for (const media of ["video", "image"] as const) {
  test(`an exact ${media} match keeps its visual weight beside other media and text`, async (t) => {
    const dir = await tempDir("mixed-visual");
    const index = await LocalIndex.open({
      dir,
      collection: "mixed",
      embedder: new ScriptedEmbedder(64, { inputs: ["image", "video", "text"] }),
      fields: {},
    });
    t.after(async () => {
      await index.close();
      await cleanup(dir);
    });
    const words = "harbour sunset";
    await syncSource(index, {
      async list() {
        const ids = ["image", "video", ...Array.from({ length: 12 }, (_, i) => `text-${i}`)];
        return ids.map((id) => ({ id, uri: `doc://${id}`, path: id, version: "1" }));
      },
      async load({ id }) {
        const text = id === media ? words : id.startsWith("text-") ? "harbour" : "snow";
        const bytes = new TextEncoder().encode(text);
        if (id === "image")
          return { bytes, views: [{ view: "photo", kind: "image", image: bytes }] };
        if (id === "video")
          return { bytes, views: [{ view: "clip", kind: "video", video: bytes }] };
        return { bytes, views: [{ view: "body", kind: "text", text }] };
      },
    });
    const { hits } = await index.find({ words, limit: 5 });
    const match = hits.find((hit) => hit.id === media);
    assert.equal(match?.media, media);
    assert.equal(match.score.toFixed(3), "0.500");
  });
}

test("image and video share one vote per space", () => {
  const visual = (space: string, document: string) => ({
    kind: "pictures" as const,
    space,
    passages: [{ key: document, document, score: 1 }],
  });
  const mixed = mixByScores(
    [visual("both", "clip"), visual("both", "photo"), visual("other", "photo")],
    [],
  );
  assert.deepEqual(
    mixed.map(({ document, score }) => [document, score]),
    [
      ["photo", 1],
      ["clip", 0.5],
    ],
  );
});
