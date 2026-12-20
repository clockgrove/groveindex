import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { type IndexHit, pendingSource, syncSource } from "../src/contract.ts";
import { GroveIndexError } from "../src/errors.ts";
import { FOLDER_FIELDS, folderSource } from "../src/folder.ts";
import { LocalIndex } from "../src/local.ts";
import { MemoryStore } from "../src/memory-store.ts";
import { ScriptedAudioEmbedder, ScriptedEmbedder, ScriptedTranscriber } from "../src/scripted.ts";
import type { Source } from "../src/source.ts";
import type { Transcriber, TranscriptSegment } from "../src/transcriber.ts";
import { cleanup, tempDir } from "./helpers/fixture.ts";
import { type StandInVideo, videoStandIn } from "./helpers/video.ts";

const CLIP: StandInVideo = {
  video: true,
  durationS: 20,
  frames: [
    { t: 0, caption: "red lantern on a porch" },
    { t: 4.5, caption: "blue rowing boat on a calm lake" },
    { t: 12, caption: "snowy mountain ridge" },
  ],
};
const SPOKEN: StandInVideo = { ...CLIP, speech: "the harbour bell rings twice", leadS: 12 };

class Counting implements Transcriber {
  readonly id = "paid-scripted";
  readonly revision = "1";
  readonly paid = true;
  calls = 0;
  private readonly inner = new ScriptedTranscriber({ segmentS: 2 });
  transcribe(audio: Uint8Array): Promise<TranscriptSegment[]> {
    this.calls++;
    return this.inner.transcribe(audio);
  }
}

describe("video search over a folder", () => {
  const dirs: string[] = [];
  const locals: LocalIndex[] = [];
  after(async () => {
    for (const l of locals) l.close();
    await cleanup(...dirs);
  });

  async function open(
    video: StandInVideo,
    o: { ffmpeg?: boolean; audioSpace?: boolean; transcriber?: Transcriber } = {},
  ) {
    const {
      ffmpeg = true,
      audioSpace = true,
      transcriber = new ScriptedTranscriber({ segmentS: 2 }),
    } = o;
    const root = await tempDir("video-root");
    const empty = await tempDir("video-path");
    const work = await tempDir("video-work");
    const stand = await videoStandIn({ "clip.mp4": video });
    dirs.push(root, empty, work, stand.dir);
    await writeFile(join(root, "clip.mp4"), "container bytes");
    const source: Source = folderSource(root, {
      ...(ffmpeg && { ffmpeg: stand.ffmpeg }),
      env: { PATH: empty },
    });
    const local = await LocalIndex.open({
      dir: work,
      embedder: new ScriptedEmbedder(768),
      ...(audioSpace && { spaces: [new ScriptedAudioEmbedder(512)] }),
      transcriber,
      fields: FOLDER_FIELDS,
      store: new MemoryStore(FOLDER_FIELDS),
      source,
    });
    locals.push(local);
    return { local, source };
  }

  describe("by frames", () => {
    let local: LocalIndex;
    before(async () => {
      ({ local } = await open(CLIP));
      await syncSource(local, (await open(CLIP)).source);
    });

    it("finds the video and the frame's moment by words", async () => {
      const { hits } = await local.find({ words: "rowing boat" });
      assert.equal(hits[0]?.id, "clip.mp4");
      assert.equal(hits[0]?.media, "image");
      assert.deepEqual(hits[0]?.anchor, { startS: 4.5, endS: 12 });
    });

    it("finds the frame from an image example", async () => {
      const bytes = Buffer.from("snowy mountain ridge").toString("base64");
      const { hits } = await local.find({ like: [{ image: bytes }] });
      assert.equal(hits[0]?.id, "clip.mp4");
      assert.deepEqual(hits[0]?.anchor, { startS: 12, endS: 20 });
    });

    it("holds the video as a video", async () => {
      const { hits } = await local.find({ words: "clip.mp4", where: "media = video" });
      assert.equal(hits[0]?.id, "clip.mp4");
    });
  });

  describe("by the audio track", () => {
    it("returns a spoken word's moment in the video's timeline", async () => {
      const { local, source } = await open(SPOKEN);
      await syncSource(local, source);
      const { hits } = await local.find({ words: "the harbour bell rings twice", limit: 10 });
      assert.equal(hits[0]?.id, "clip.mp4");
      assert.equal(hits[0]?.media, "transcript");
      const a = hits[0]?.anchor as { startS: number; endS: number };
      assert.ok(a.startS >= 10 && a.endS <= 20 && a.endS > a.startS);
      for (const h of hits.filter((x) => x.media === "audio")) {
        assert.deepEqual(h.anchor, { startS: 10, endS: 20 });
      }
    });
  });

  describe("without FFmpeg", () => {
    it("indexes the video by text and fields, and status says why", async () => {
      const { local, source } = await open(SPOKEN, { ffmpeg: false });
      await syncSource(local, source);
      const { hits } = await local.find({ words: "clip.mp4" });
      assert.equal(hits[0]?.id, "clip.mp4");
      assert.equal(hits[0]?.anchor, undefined);
      const missing = {
        name: "ffmpeg",
        found: false,
        formats: "video and every audio format but WAV",
      };
      assert.ok(
        (await local.status()).decoders?.some((d) => JSON.stringify(d) === JSON.stringify(missing)),
      );
    });

    it("says why for an image-only index too", async () => {
      const { local } = await open(SPOKEN, { ffmpeg: false, audioSpace: false });
      const found = (await local.status()).decoders?.find((d) => d.name === "ffmpeg");
      assert.deepEqual(found, {
        name: "ffmpeg",
        found: false,
        formats: "video and every audio format but WAV",
      });
    });
  });

  describe("with a paid transcriber", () => {
    it("counts seconds in pending, runs only when named", async () => {
      const t = new Counting();
      const { local, source } = await open(SPOKEN, { transcriber: t });
      const p = await pendingSource(local, source);
      assert.ok(Math.abs(p.transcribeSeconds - 12) < 0.1);
      assert.equal(t.calls, 0);
      await assert.rejects(
        () => syncSource(local, source),
        (e: unknown) =>
          e instanceof GroveIndexError &&
          e.code === "invalid_input" &&
          e.details?.reason === "transcriber_not_named",
      );
      assert.equal(t.calls, 0);
      await syncSource(local, source, { transcriber: t.id });
      assert.ok(t.calls > 0);
      const { hits } = await local.find({ words: "the harbour bell rings twice", limit: 10 });
      const hit = hits.find((h: IndexHit) => h.id === "clip.mp4");
      assert.ok(hit?.signals.some((s) => s.signal === "words-audio" && s.score > 0));
    });
  });
});
