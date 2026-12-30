import assert from "node:assert/strict";
import { after, describe, it } from "node:test";
import { pendingSource, syncSource } from "../../src/sync-source.ts";
import type { Embedder } from "../../src/embedder.ts";
import { LocalIndex } from "../../src/local.ts";
import { ScriptedEmbedder } from "../../src/scripted.ts";
import type { LoadedView, Source } from "../../src/source.ts";
import { cleanup, tempDir } from "../helpers/fixture.ts";

/** Records what each method of a scripted embedder was asked to embed. */
function recording(id: string, inputs: ("image" | "text" | "audio" | "video")[]) {
  const inner = new ScriptedEmbedder(64, { inputs });
  const calls = { image: 0, text: 0, audio: 0, video: 0 };
  const embedder: Embedder & { calls: typeof calls } = {
    id,
    revision: "1",
    dimension: inner.dimension,
    inputs,
    calls,
    embedTexts: (xs) => {
      calls.text += xs.length;
      return inner.embedTexts(xs);
    },
  };
  for (const [kind, method] of [
    ["image", "embedImages"],
    ["audio", "embedAudio"],
    ["video", "embedVideo"],
  ] as const) {
    if (!inputs.includes(kind)) continue;
    const embed = (
      inner as unknown as Record<string, (b: Uint8Array[]) => Promise<Float32Array[]>>
    )[kind === "audio" ? "embedImages" : method];
    if (embed === undefined) continue;
    embedder[method] = (xs: Uint8Array[]) => {
      calls[kind] += xs.length;
      return embed.call(inner, xs);
    };
  }
  return embedder;
}

const bytes = (s: string) => new TextEncoder().encode(s);

const source: Source = {
  async list() {
    return [{ id: "a", uri: "doc://a", path: "a.bin", version: "1", text: "a harbour at dawn" }];
  },
  async load() {
    const views: LoadedView[] = [
      { view: "", kind: "image", image: bytes("harbour photo") },
      { view: "clip", kind: "video", video: bytes("harbour film") },
      { view: "voice", kind: "audio", audio: bytes("harbour sound") },
      { view: "caption", kind: "text", text: "boats in the harbour" },
    ];
    return { bytes: bytes("a"), views };
  },
};

describe("views reach only the spaces whose inputs take their kind", () => {
  const dirs: string[] = [];
  const opened: LocalIndex[] = [];
  after(async () => {
    for (const l of opened) await l.close();
    await cleanup(...dirs);
  });

  it("routes each kind, counts video per space and describes it", async () => {
    const dir = await tempDir("video-routing");
    dirs.push(dir);
    const textVideo = recording("text-video", ["text", "video"]);
    const imageText = recording("image-text", ["image", "text"]);
    const index = await LocalIndex.open({
      dir,
      collection: "clips",
      embedder: textVideo,
      spaces: [imageText],
      fields: {},
    });
    opened.push(index);

    const pending = await pendingSource(index, source);
    assert.equal(pending.video, 1);
    const bySpace = Object.fromEntries(pending.spaces.map((s) => [s.space, s]));
    assert.equal(bySpace["text-video"]?.video, 1);
    assert.equal(bySpace["text-video"]?.images, 0);
    assert.equal(bySpace["text-video"]?.audio, 0);
    assert.equal(bySpace["image-text"]?.video, 0);
    assert.equal(bySpace["image-text"]?.images, 1);

    await syncSource(index, source);
    assert.deepEqual(
      [textVideo.calls.image, textVideo.calls.audio, textVideo.calls.video],
      [0, 0, 1],
    );
    assert.ok(textVideo.calls.text > 0);
    assert.deepEqual(
      [imageText.calls.image, imageText.calls.audio, imageText.calls.video],
      [1, 0, 0],
    );
    assert.ok(imageText.calls.text > 0);

    const description = await index.describe();
    assert.ok(description.media.includes("video"));
    assert.ok(description.media.includes("image"));
    assert.deepEqual(
      description.spaces.map((s) => s.inputs),
      [
        ["text", "video"],
        ["image", "text"],
      ],
    );
  });
});
