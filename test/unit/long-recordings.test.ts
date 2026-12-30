import assert from "node:assert/strict";
import { chmod, mkdir, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, test } from "node:test";
import { openIndex } from "../../src/index.ts";
import type { TranscriptSegment } from "../../src/transcriber.ts";
import { checkVideoOptions, mediaDocument } from "../../src/media.ts";
import {
  ScriptedAudioEmbedder,
  ScriptedEmbedder,
  ScriptedTranscriber,
} from "../../src/scripted.ts";
import type { LoadedDocument, Source } from "../../src/source.ts";
import { changed, sha256Hex, viewBytes, withoutReads } from "../../src/source.ts";
import { serverScope } from "../../src/sandbox.ts";
import { syncSource } from "../../src/sync-source.ts";
import { cleanup, tempDir } from "../helpers/fixture.ts";
import { videoStandIn } from "../helpers/video.ts";
import { spokenWav } from "../helpers/wav.ts";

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

const failed = ({ unread }: { unread?: { id: string; code: string }[] }) =>
  unread?.map(({ id, code }) => [id, code]);

test("a recording that is gone or changed fails alone, however its views are sent", async () => {
  const { wav, options } = await recordings();
  const kept = await readFile(wav);
  for (const [readsViews, spoil] of [
    [true, () => rm(wav)],
    [false, () => rm(wav)],
    [false, () => writeFile(wav, spokenWav("something else", { leadS: 25 }))],
  ] as const) {
    await writeFile(wav, kept);
    const { index } = await open();
    if (!readsViews) Object.defineProperty(index, "readsViews", { value: false });
    const sync = index.sync.bind(index);
    const reported: string[] = [];
    index.sync = async (request) => {
      const result = await sync(request);
      reported.push(...(result.unread ?? []).map((u) => u.id));
      return result;
    };
    const documents = {
      spoiled: async () => {
        const doc = await mediaDocument("audio", { path: wav }, options, 10);
        await spoil();
        return doc;
      },
      other: () => mediaDocument("audio", { bytes: kept }, options),
    };
    const done = await syncSource(index, source(documents));
    assert.deepEqual(failed(done), [["spoiled", "decode_failed"]]);
    assert.deepEqual(reported, readsViews ? ["spoiled"] : []);
    assert.equal((await index.find({ words: "harbour" })).hits[0]?.id, "other");
  }
});

test("a queued document with a view that cannot be read goes without it", async () => {
  const view = { view: "w0", kind: "audio" as const, sha256: "a".repeat(64) };
  const read = async () => {
    throw changed("w0");
  };
  const text = { view: "p0", kind: "text" as const, sha256: "b".repeat(64), text: "kept" };
  const { request, unread } = await withoutReads({
    documents: [
      {
        id: "talk",
        uri: "talk",
        version: "1",
        content: { sha256: "c", views: [{ ...view, read }, text] },
      },
    ],
  });
  assert.deepEqual(failed({ unread }), [["talk", "decode_failed"]]);
  assert.deepEqual(request.documents[0]?.content?.views, [text]);
  assert.notEqual(request.documents[0]?.content?.sha256, "c");
});

test("a recording that changes takes no view from another with the same silence", async () => {
  const { wav, options } = await recordings();
  const other = join(wav, "../other.wav");
  await writeFile(other, spokenWav("quiet meadow", { leadS: 20 }));
  const { index } = await open();
  const done = await syncSource(
    index,
    source({
      good: () => mediaDocument("audio", { path: other }, options, 10),
      changed: async () => {
        const doc = await mediaDocument("audio", { path: wav }, options, 10);
        await writeFile(wav, "RIFF____WAVEfmt ");
        return doc;
      },
    }),
  );
  assert.deepEqual(failed(done), [["changed", "decode_failed"]]);
  assert.equal(done.embeddedAudio, 2);
});

test("a recording that is replaced while it is read is reported as changed", async () => {
  const { wav, options } = await recordings();
  const folder = join(wav, "../folder");
  await mkdir(folder);
  const path = join(folder, "talk.wav");
  const kept = join(wav, "../kept.wav");
  const copy = () =>
    rename(path, kept).then(() => writeFile(path, spokenWav("another talk", { leadS: 20 })));
  const link = () => rename(path, kept).then(() => symlink(kept, path));
  const moved = async () => {
    await rename(folder, `${folder}-moved`);
    await symlink(`${folder}-moved`, folder);
  };
  for (const [name, replace] of Object.entries({ copy, link, moved })) {
    await writeFile(path, spokenWav("harbour lantern", { leadS: 20 }));
    const doc = await serverScope(() =>
      mediaDocument("audio", { path, within: join(wav, "..", "folder") }, options, 10),
    );
    assert.equal(doc.views.length, 3);
    await replace();
    const again = serverScope(() => viewBytes(doc.views[0]!));
    if (name === "moved") {
      // Its folder is a link now, and leads to the same file.
      assert.equal(sha256Hex((await again)!), doc.views[0]!.sha256);
    } else await assert.rejects(again, { code: "decode_failed", details: { reason: "changed" } });
    if (name !== "moved") await rm(path);
  }
  const outside = await mediaDocument("audio", { path: wav, within: folder }, options);
  assert.deepEqual([outside.views, outside.problem?.code], [[], "decode_failed"]);
});

test("the next sync reads what could not be read, and nothing else", async (t) => {
  const { wav, options } = await recordings();
  const kept = await readFile(wav);
  const { index, heard } = await open();
  let spoil = false;
  const loads: string[] = [];
  const read = (id: string, path: string) => async () => {
    loads.push(id);
    const doc = await mediaDocument("audio", { path }, options, 10);
    if (id === "changed" && spoil) await writeFile(path, "RIFF____WAVEfmt ");
    return doc;
  };
  const paths = Object.fromEntries(
    ["closed", "changed", "other"].map((id) => [id, join(wav, `../${id}.wav`)]),
  );
  const write = (id: string) =>
    writeFile(paths[id]!, id === "other" ? kept : spokenWav(`${id} talk`, { leadS: 20 }));
  for (const id of Object.keys(paths)) await write(id);
  const documents = source(
    Object.fromEntries(Object.entries(paths).map(([id, path]) => [id, read(id, path)])),
  );
  await chmod(paths.closed!, 0);
  // A user who may read every file is not refused.
  if (
    await readFile(paths.closed!).then(
      () => true,
      () => false,
    )
  )
    return t.skip("runs as root");
  spoil = true;
  const first = await syncSource(index, documents);
  assert.deepEqual(failed(first)?.sort(), [
    ["changed", "decode_failed"],
    ["closed", "decode_failed"],
  ]);
  assert.deepEqual(loads.sort(), ["changed", "closed", "other"]);

  await chmod(paths.closed!, 0o600);
  await write("changed");
  spoil = false;
  loads.length = heard.length = 0;
  const second = await syncSource(index, documents);
  assert.deepEqual([second.unread, loads.sort()], [undefined, ["changed", "closed"]]);
  assert.deepEqual(heard.map((h) => h.text).sort(), ["changed talk", "closed talk"]);
  // The silence was embedded with the first document.
  assert.equal(second.embeddedAudio, 2);
  assert.equal((await index.find({ words: "closed" })).hits[0]?.view, "t0");

  loads.length = 0;
  await syncSource(index, documents);
  assert.deepEqual(loads, []);

  // Now all are indexed. One that can't be read keeps what the index has of it.
  const later: Source = {
    ...documents,
    list: async () => (await documents.list()).map((d) => ({ ...d, version: "2" })),
  };
  for (const readsViews of [true, false]) {
    Object.defineProperty(index, "readsViews", { value: readsViews, configurable: true });
    await chmod(paths.closed!, 0);
    await writeFile(paths.changed!, spokenWav("fresh words", { leadS: 20 }));
    spoil = true;
    const third = await syncSource(index, later);
    assert.deepEqual(failed(third)?.length, 2);
    for (const id of ["changed", "closed"])
      assert.equal((await index.find({ words: id })).hits[0]?.view, "t0", id);
  }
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
