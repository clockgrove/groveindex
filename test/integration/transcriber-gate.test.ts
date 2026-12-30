import { bearer, keys } from "../helpers/access.ts";
import assert from "node:assert/strict";
import { chmod, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import type { PutDocument, PutWritten } from "../../src/contract/documents.ts";
import type { IndexHit } from "../../src/contract/find.ts";
import type { Index } from "../../src/contract/index-interface.ts";
import { pendingSource, syncSource } from "../../src/sync-source.ts";
import { GroveIndexError } from "../../src/errors.ts";
import { folderSource } from "../../src/folder.ts";
import { LocalIndex } from "../../src/local.ts";
import { MemoryStore } from "../../src/memory-store.ts";
import { openClient } from "../helpers/client.ts";
import {
  ScriptedAudioEmbedder,
  ScriptedEmbedder,
  ScriptedTranscriber,
} from "../../src/scripted.ts";
import { type RunningServer, startServer } from "../../src/server.ts";
import type { Source } from "../../src/source.ts";
import type { AudioInput, Transcriber, Transcript } from "@clockgrove/groveconvert/media";
import { spokenWav } from "../helpers/wav.ts";
import { cleanup, tempDir } from "../helpers/fixture.ts";
import { MEDIA_FIELDS, mediaSource } from "../helpers/media.ts";

const TEST_KEY = bearer;
const KEY_VARIABLE = "GROVEINDEX_GATE_TEST_KEY";
process.env[KEY_VARIABLE] = TEST_KEY;

const NOTE: PutDocument = { id: "note", markdown: "a note on the harbour" };
const TALK: PutDocument = {
  id: "talk",
  bytes: Buffer.from(spokenWav("the harbour master describes the foghorn")).toString("base64"),
  mediaType: "audio/wav",
};

class Marked implements Transcriber {
  readonly id = "marked-transcriber";
  readonly revision = "1";
  readonly paid: boolean;
  readonly leavesMachine: boolean;
  calls = 0;
  private readonly inner = new ScriptedTranscriber();
  constructor(marks: { paid?: boolean; leavesMachine?: boolean }) {
    this.paid = marks.paid ?? false;
    this.leavesMachine = marks.leavesMachine ?? false;
  }
  transcribe(audio: AudioInput): Promise<Transcript> {
    this.calls++;
    return this.inner.transcribe(audio);
  }
}

describe("a gated transcriber", () => {
  const dirs: string[] = [];
  const locals: LocalIndex[] = [];
  const servers: RunningServer[] = [];
  after(async () => {
    for (const s of servers) await s.close();
    for (const l of locals) await l.close();
    await cleanup(...dirs);
  });

  async function open(transcriber: Transcriber, extra: { source?: Source } = {}) {
    const dir = await tempDir("gate");
    dirs.push(dir);
    const store = new MemoryStore();
    const local = await LocalIndex.open({
      dir,
      embedder: new ScriptedEmbedder(768),
      spaces: [new ScriptedAudioEmbedder(512)],
      transcriber,
      fields: MEDIA_FIELDS,
      store,
      ...extra,
    });
    locals.push(local);
    return { local, store };
  }

  for (const marks of [{ paid: true }, { leavesMachine: true }]) {
    const label = Object.keys(marks)[0];
    describe(`marked ${label}`, () => {
      it("reports seconds in pending, and refuses an unnamed sync", async () => {
        const t = new Marked(marks);
        const { local, store } = await open(t);
        const media = mediaSource();
        const p = await pendingSource(local, media.source);
        assert.ok(p.transcribeS > 0);
        assert.equal(t.calls, 0);
        await assert.rejects(
          () => syncSource(local, media.source),
          (e: unknown) =>
            e instanceof GroveIndexError &&
            (e.details as { reason?: string } | undefined)?.reason === "transcriber_not_named",
        );
        assert.equal(t.calls, 0);
        assert.equal((await store.sources("media")).length, 0);
        assert.equal((await local.status()).documents, 0);
      });

      it("refuses an unnamed rebuild before emptying the collection", async () => {
        const t = new Marked(marks);
        const { local } = await open(t);
        await syncSource(local, mediaSource().source, { transcriber: t.id });
        const before = (await local.status()).documents;
        assert.ok(before > 0);
        const calls = t.calls;
        await assert.rejects(
          () => syncSource(local, mediaSource().source, { rebuild: true }),
          (e: unknown) => (e as GroveIndexError).details?.reason === "transcriber_not_named",
        );
        assert.equal(t.calls, calls);
        assert.equal((await local.status()).documents, before);
      });

      it("runs when the sync names it, and anchors the transcript", async () => {
        const t = new Marked(marks);
        const { local } = await open(t);
        await syncSource(local, mediaSource().source, { transcriber: t.id });
        assert.ok(t.calls > 0);
        const found = await local.find({ words: "ships wait outside the bay", limit: 5 });
        const hit = found.hits.find((h) => h.id === "talk/interview") as IndexHit;
        assert.equal(hit.media, "transcript");
        assert.deepEqual(hit.anchor, { startS: 5, endS: 10 });
      });

      it("does not run for another name", async () => {
        const t = new Marked(marks);
        const { local } = await open(t);
        await assert.rejects(() => syncSource(local, mediaSource().source, { transcriber: "x" }));
        assert.equal(t.calls, 0);
      });

      it("is named across the wire", async () => {
        const t = new Marked(marks);
        const { local } = await open(t);
        const server = await startServer({ indexes: [local], keys, host: "127.0.0.1" });
        servers.push(server);
        const remote = (await openClient({
          url: server.url,
          keyVariable: KEY_VARIABLE,
          collection: "default",
        })) as Index;
        await assert.rejects(() => syncSource(remote, mediaSource().source));
        assert.equal(t.calls, 0);
        await syncSource(remote, mediaSource().source, { transcriber: t.id });
        assert.ok(t.calls > 0);
      });

      it("refuses an unnamed put of audio before writing any of it, in put's own terms", async () => {
        const t = new Marked(marks);
        const { local } = await open(t);
        await assert.rejects(
          () => local.put([NOTE, TALK]),
          (e: unknown) =>
            e instanceof GroveIndexError &&
            e.details?.reason === "transcriber_not_named" &&
            e.message.includes("the put names it") &&
            (e.hint ?? "").includes(`--transcriber ${t.id}`),
        );
        assert.equal(t.calls, 0);
        assert.equal((await local.status()).documents, 0);
        assert.deepEqual((await local.put(NOTE)).writtenIds, ["note"]);
      });

      it("runs on a put that names it, here and across the wire", async () => {
        const t = new Marked(marks);
        const { local } = await open(t);
        const r = await local.put(TALK, { transcriber: t.id });
        assert.deepEqual(r.writtenIds, ["talk"]);
        assert.ok(t.calls > 0);
        const t2 = new Marked(marks);
        const other = await open(t2);
        const server = await startServer({
          indexes: [other.local],
          keys,
          host: "127.0.0.1",
        });
        servers.push(server);
        const remote = (await openClient({
          url: server.url,
          keyVariable: KEY_VARIABLE,
          collection: "default",
        })) as Index;
        await assert.rejects(
          () => remote.put(TALK),
          (e: unknown) => (e as GroveIndexError).details?.reason === "transcriber_not_named",
        );
        assert.equal(t2.calls, 0);
        assert.deepEqual(
          ((await remote.put(TALK, { transcriber: t2.id })) as PutWritten).writtenIds,
          ["talk"],
        );
        assert.ok(t2.calls > 0);
      });

      it("shows its marks in describe", async () => {
        const { local } = await open(new Marked(marks));
        assert.deepEqual((await local.describe()).transcriber, {
          id: "marked-transcriber",
          revision: "1",
          ...marks,
        });
      });
    });
  }

  it("is named across the wire when the audio goes in parts", async () => {
    const t = new Marked({ paid: true });
    const dir = await tempDir("gate-parts");
    dirs.push(dir);
    const local = await LocalIndex.open({
      dir,
      embedder: new ScriptedEmbedder(768),
      spaces: [new ScriptedAudioEmbedder(512)],
      transcriber: t,
      fields: MEDIA_FIELDS,
    });
    locals.push(local);
    const server = await startServer({ indexes: [local], keys, host: "127.0.0.1" });
    servers.push(server);
    const remote = await openClient({
      url: server.url,
      keyVariable: KEY_VARIABLE,
      collection: "default",
    });
    assert.ok((await remote.describe()).partLimit);
    await assert.rejects(
      () => syncSource(remote, mediaSource().source),
      (e: unknown) => (e as GroveIndexError).details?.reason === "transcriber_not_named",
    );
    assert.equal(t.calls, 0);
    assert.equal((await local.status()).documents, 0);
    await syncSource(remote, mediaSource().source, { transcriber: t.id });
    assert.ok(t.calls > 0);
  });

  it("runs unnamed when not gated, and describes no marks", async () => {
    const t = new Marked({});
    const { local } = await open(t);
    await syncSource(local, mediaSource().source);
    assert.ok(t.calls > 0);
    assert.deepEqual((await local.describe()).transcriber, { id: t.id, revision: "1" });
  });

  it("names in status the FFmpeg decoder its source decodes with", async () => {
    const empty = await tempDir("gate-path");
    dirs.push(empty);
    const env = { PATH: empty };
    const missing = await open(new Marked({}), { source: folderSource(empty, { env }) });
    const absent = (await missing.local.status()).decoders;
    assert.deepEqual(absent, [
      { name: "wav", found: true, formats: "WAV" },
      { name: "ffmpeg", found: false, formats: "video and every audio format but WAV" },
    ]);
    const bin = join(empty, "bin");
    await mkdir(bin);
    const stand = join(bin, "ffmpeg");
    await writeFile(stand, "#!/bin/sh\n");
    await chmod(stand, 0o755);
    const source = folderSource(empty, { ffmpeg: stand, env });
    const present = await open(new Marked({}), { source });
    const ffmpeg = (await present.local.status()).decoders?.find((d) => d.name === "ffmpeg");
    assert.deepEqual(ffmpeg, {
      name: "ffmpeg",
      found: true,
      path: stand,
      formats: "video and every audio format but WAV",
    });
    const sourceless = await open(new Marked({}));
    assert.equal((await sourceless.local.status()).decoders, undefined);
  });

  it("names the missing FFmpeg for an image-only index over a folder source", async () => {
    const dir = await tempDir("gate-image-folder");
    dirs.push(dir);
    const local = await LocalIndex.open({
      dir,
      embedder: new ScriptedEmbedder(768),
      fields: MEDIA_FIELDS,
      store: new MemoryStore(),
      source: folderSource(dir, { env: { PATH: dir } }),
    });
    locals.push(local);
    const ffmpeg = (await local.status()).decoders?.find((d) => d.name === "ffmpeg");
    assert.deepEqual(ffmpeg, {
      name: "ffmpeg",
      found: false,
      formats: "video and every audio format but WAV",
    });
  });

  it("lists no decoders for an image-only index", async () => {
    const dir = await tempDir("gate-image");
    dirs.push(dir);
    const local = await LocalIndex.open({
      dir,
      embedder: new ScriptedEmbedder(768),
      fields: MEDIA_FIELDS,
      store: new MemoryStore(),
    });
    locals.push(local);
    assert.equal((await local.status()).decoders, undefined);
  });
});
