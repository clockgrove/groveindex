import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, test } from "node:test";
import { openIndex } from "../src/index.ts";
import type { TranscriptSegment } from "../src/transcriber.ts";
import { checkVideoOptions, mediaDocument } from "../src/media.ts";
import { ScriptedAudioEmbedder, ScriptedEmbedder, ScriptedTranscriber } from "../src/scripted.ts";
import type { LoadedDocument, Source } from "../src/source.ts";
import { sha256Hex, viewBytes } from "../src/source.ts";
import { syncSource } from "../src/sync-source.ts";
import { cleanup, tempDir } from "./helpers/fixture.ts";
import { videoStandIn } from "./helpers/video.ts";
import { spokenWav } from "./helpers/wav.ts";

const dirs: string[] = [];
after(() => cleanup(...dirs));

/** A recording that says "harbour lantern" across its 20th second, and a video with that sound. */
async function recordings() {
  const dir = await tempDir("long-recordings");
  const wav = join(dir, "talk.wav");
  await writeFile(wav, spokenWav("harbour lantern", { leadS: 20 - 5 / 48000 }));
  const video = join(dir, "clip.mp4");
  await writeFile(video, "container bytes");
  const stand = await videoStandIn({
    "clip.mp4": {
      video: true,
      durationS: 45,
      speech: "harbour lantern",
      leadS: 20 - 5 / 48000,
      frames: [
        { t: 0, caption: "red lantern" },
        { t: 9, caption: "blue boat" },
        // The third part of 10 seconds has no frame.
        { t: 31, caption: "snowy road" },
      ],
    },
  });
  dirs.push(dir, stand.dir);
  const options = { ...checkVideoOptions(), ffmpeg: stand.ffmpeg };
  return { wav, video, options };
}

const collect = async ({ views, sha256 }: LoadedDocument) => ({
  sha256,
  // Backwards, so that every part is decoded again.
  views: await Promise.all(
    views.toReversed().map(async ({ read, ...v }) => ({
      ...v,
      bytes: sha256Hex((await viewBytes({ ...v, read: read! }))!),
    })),
  ),
});

function source(documents: Record<string, () => Promise<LoadedDocument>>): Source {
  return {
    list: async () =>
      Object.keys(documents).map((id) => ({ id, uri: id, path: id, version: "1", text: id })),
    load: (doc) => documents[doc.id]!(),
  };
}

/** An index, and what its transcriber heard. */
async function open() {
  const dir = await tempDir("long-recordings-index");
  dirs.push(dir);
  const heard: TranscriptSegment[] = [];
  const transcriber = new ScriptedTranscriber();
  const transcribe = transcriber.transcribe.bind(transcriber);
  transcriber.transcribe = async (audio) => {
    const transcript = await transcribe(audio);
    heard.push(...transcript.segments);
    return transcript;
  };
  const index = await openIndex({
    backend: "local",
    dir,
    fields: {},
    store: { memory: true },
    embedder: new ScriptedEmbedder(),
    spaces: [new ScriptedAudioEmbedder()],
    transcriber,
  });
  return { index, heard };
}

test("a recording read in parts gives the views and the transcript of the whole", async () => {
  const { wav, video, options } = await recordings();
  for (const [kind, path] of [
    ["audio", wav],
    ["video", video],
  ] as const) {
    const whole = await mediaDocument(kind, { path }, options);
    const parts = await mediaDocument(kind, { path }, options, 10);
    assert.equal(whole.views.length, kind === "audio" ? 3 : 6);
    assert.deepEqual(await collect(parts), await collect(whole));

    const read = async (doc: LoadedDocument) => {
      const { index, heard } = await open();
      const { embeddedAudio, embeddedImages } = await syncSource(
        index,
        source({ talk: async () => doc }),
      );
      return { heard, embeddedAudio, embeddedImages };
    };
    const { heard, ...counts } = await read(parts);
    assert.deepEqual(heard, [{ startS: 10, endS: 15, text: "harbour lantern" }]);
    assert.deepEqual({ heard, ...counts }, await read(whole));
  }
});

test("a recording that changes while it is read fails alone", async () => {
  const { wav, options } = await recordings();
  const kept = await readFile(wav);
  const { index, heard } = await open();
  const done = await syncSource(
    index,
    source({
      changed: async () => {
        const doc = await mediaDocument("audio", { path: wav }, options, 10);
        await writeFile(wav, spokenWav("something else", { leadS: 25 }));
        return doc;
      },
      other: () => mediaDocument("audio", { bytes: kept }, options),
    }),
  );
  assert.deepEqual(
    done.unread?.map(({ id, code }) => [id, code]),
    [["changed", "decode_failed"]],
  );
  assert.equal(done.written, 2);
  assert.deepEqual(
    heard.map((h) => h.text),
    ["harbour lantern"],
  );
});

test("a batch ends by the size of its media", async () => {
  const { index } = await open();
  const sent: number[] = [];
  const sync = index.sync.bind(index);
  index.sync = (request) => {
    sent.push(request.documents.filter((d) => d.content).length);
    return sync(request);
  };
  const wav = spokenWav("harbour");
  const view = { view: "", kind: "audio" as const, audio: wav, size: 100 * 1024 * 1024 };
  const load = async () => ({ bytes: wav, views: [view] });
  await syncSource(index, source({ a: load, b: load, c: load }));
  assert.deepEqual(sent, [0, 2, 1]);
});
