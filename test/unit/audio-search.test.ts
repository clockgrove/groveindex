import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import type { IndexHit } from "../../src/contract/find.ts";
import { toBase64 } from "../../src/portable.ts";
import { syncSource } from "../../src/sync-source.ts";
import { FOLDER_FIELDS, folderSource } from "../../src/folder.ts";
import { LocalIndex } from "../../src/local.ts";
import { MemoryStore } from "../../src/memory-store.ts";
import {
  ScriptedAudioEmbedder,
  ScriptedEmbedder,
  ScriptedTranscriber,
} from "../../src/scripted.ts";
import { cleanup, tempDir } from "../helpers/fixture.ts";
import { fakeFfmpeg } from "../helpers/ffmpeg.ts";
import { spokenWav } from "../helpers/wav.ts";

const clip = spokenWav("birdsong\nthe grove opens at noon", { leadS: 12 });

describe("audio search over a folder", () => {
  const dirs: string[] = [];
  const locals: LocalIndex[] = [];
  after(async () => {
    for (const l of locals) await l.close();
    await cleanup(...dirs);
  });

  /** An index over a fresh folder; PATH names an empty directory, so no FFmpeg is ever found. */
  async function open(files: Record<string, Uint8Array | string>) {
    const root = await tempDir("audio-root");
    const bin = await tempDir("audio-bin");
    const work = await tempDir("audio-work");
    dirs.push(root, bin, work);
    for (const [name, bytes] of Object.entries(files)) {
      await mkdir(join(root, name, ".."), { recursive: true });
      await writeFile(join(root, name), bytes);
    }
    const env = { PATH: bin };
    const source = folderSource(root, { env });
    const local = await LocalIndex.open({
      dir: work,
      embedder: new ScriptedEmbedder(768),
      spaces: [new ScriptedAudioEmbedder(512)],
      transcriber: new ScriptedTranscriber({ segmentS: 2 }),
      fields: FOLDER_FIELDS,
      store: new MemoryStore(),
      source,
    });
    locals.push(local);
    const sync = await syncSource(local, source);
    return { local, sync, source, bin };
  }

  describe("with a sound, speech, another clip and a picture", () => {
    let local: LocalIndex;
    let sync: Awaited<ReturnType<typeof open>>["sync"];
    before(async () => {
      ({ local, sync } = await open({
        "clip.wav": clip,
        "other.wav": spokenWav("rain thunder"),
        "cat.png": "a cat on a mat",
      }));
    });

    function inClip(hit: IndexHit | undefined): void {
      assert.equal(hit?.id, "clip.wav");
      const a = hit.anchor as { startS: number; endS: number };
      assert.equal(typeof a.startS, "number");
      assert.equal(typeof a.endS, "number");
      assert.ok(a.startS >= 10 && a.endS > a.startS);
    }

    it("embeds windows in the audio space and transcribes them", async () => {
      assert.ok(sync.embeddedAudio > 0);
      assert.ok(sync.transcribedS > 0);
      const spaces = (await local.describe()).spaces;
      assert.ok(JSON.stringify(spaces).includes("scripted-audio"));
    });

    it("finds a sound by words, with its window's start and end", async () => {
      const { hits } = await local.find({ words: "birdsong" });
      assert.equal(hits[0]?.id, "clip.wav");
      const a = hits[0]?.anchor as { startS: number; endS: number };
      assert.ok(a.startS >= 10 && a.endS <= 20 && a.endS > a.startS);
      assert.ok(
        hits[0]?.signals.some((s) => s.signal === "words-audio" && s.space === "scripted-audio"),
      );
    });

    it("finds speech by words, with its segment's start and end", async () => {
      const { hits } = await local.find({ words: "grove opens at noon" });
      inClip(hits[0]);
      assert.ok(hits[0]?.signals.some((s) => s.signal === "words-fulltext"));
    });

    it("finds a clip by an audio example", async () => {
      const { hits } = await local.find({ like: { audio: toBase64(clip) } });
      inClip(hits[0]);
    });
  });

  describe("without FFmpeg", () => {
    it("reports the missing decoder and indexes a compressed file by its text alone", async () => {
      const { local } = await open({ "song.mp3": "not really mp3", "clip.wav": clip });
      const decoders = (await local.status()).decoders ?? [];
      assert.equal(decoders.find((d) => d.name === "wav")?.found, true);
      assert.equal(decoders.find((d) => d.name === "ffmpeg")?.found, false);

      const named = await local.find({ words: "song" });
      assert.equal(named.hits[0]?.id, "song.mp3");
      assert.notEqual(named.hits[0]?.media, "audio");
      const bySound = await local.find({ words: "birdsong" });
      assert.equal(bySound.hits[0]?.id, "clip.wav");
      assert.ok(bySound.hits[0]?.signals.some((s) => s.signal === "words-audio"));
    });

    it("decodes the compressed file once FFmpeg appears, without a rebuild", async () => {
      const { local, source, bin } = await open({ "song.mp3": "not really mp3" });
      const before = (await local.find({ words: "lullaby" })).hits;
      assert.ok(before.every((h) => h.media !== "audio" && h.media !== "transcript"));
      const known = join(bin, "known.wav");
      await writeFile(known, spokenWav("lullaby"));
      await fakeFfmpeg(bin, { out: known });
      const again = await syncSource(local, source);
      assert.ok(again.embeddedAudio > 0);
      const hit = (await local.find({ words: "lullaby" })).hits[0];
      assert.equal(hit?.id, "song.mp3");
      assert.ok(hit?.media === "audio" || hit?.media === "transcript");
      assert.ok(hit?.anchor !== undefined && "startS" in hit.anchor);
    });
  });
});
