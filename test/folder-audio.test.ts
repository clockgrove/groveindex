import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { delimiter } from "node:path";
import { after, describe, it } from "node:test";
import { decodeWav, FFMPEG_ARGS } from "../src/audio.ts";
import { folderSource } from "../src/folder.ts";
import { exampleFromFile } from "../src/surface.ts";
import type { Source } from "../src/source.ts";
import { cleanup, tempDir } from "./helpers/fixture.ts";
import { fakeFfmpeg } from "./helpers/ffmpeg.ts";
import { spokenWav } from "./helpers/wav.ts";

const dirs: string[] = [];
async function dir(name: string): Promise<string> {
  const d = await tempDir(name);
  dirs.push(d);
  return d;
}

/** An `ffmpeg` that logs its arguments and writes `known` to stdout. */
async function standIn(into: string, log: string): Promise<string> {
  const known = join(into, "known.wav");
  await writeFile(known, spokenWav("known clip"));
  return fakeFfmpeg(into, { log, out: known });
}

async function load(source: Source, id: string) {
  const doc = (await source.list()).find((d) => d.id === id);
  assert.ok(doc, id);
  return { doc, loaded: await source.load(doc) };
}

async function knownViews(source: Source) {
  const { loaded } = await load(source, "a.mp3");
  assert.equal(loaded.views.length, 1);
  const v = loaded.views[0];
  assert.equal(v?.view, "w0");
  assert.equal(v?.kind, "audio");
  assert.deepEqual(v?.anchor, { startS: 0, endS: 10 / 48000 });
  const wav = decodeWav(v?.audio ?? new Uint8Array());
  assert.equal(wav.sampleRate, 48000);
  assert.equal(wav.channels.length, 1);
  assert.equal(wav.channels[0]?.length, 10);
}

describe("audio files in a folder source", () => {
  after(() => cleanup(...dirs));

  it("cuts a WAV into 10-second windows without running FFmpeg", async () => {
    const root = await dir("fa-wav");
    const bin = await dir("fa-bin");
    const log = join(bin, "log.txt");
    await standIn(bin, log);
    await writeFile(join(root, "talk.WAV"), spokenWav("hello", { leadS: 24.999 }));
    const source = folderSource(root, { env: { PATH: bin } });
    const [doc] = await source.list();
    assert.equal(doc?.fields?.media, "audio");
    const { loaded } = await load(source, "talk.WAV");
    assert.deepEqual(
      loaded.views.map((v) => [v.view, v.kind]),
      [
        ["w0", "audio"],
        ["w1", "audio"],
        ["w2", "audio"],
      ],
    );
    const len = Math.round(24.999 * 48000) + 5;
    assert.deepEqual(
      loaded.views.map((v) => v.anchor),
      [
        { startS: 0, endS: 10 },
        { startS: 10, endS: 20 },
        { startS: 20, endS: len / 48000 },
      ],
    );
    for (const v of loaded.views) {
      const wav = decodeWav(v.audio ?? new Uint8Array());
      assert.equal(wav.sampleRate, 48000);
      assert.equal(wav.channels.length, 1);
    }
    assert.equal(existsSync(log), false);
  });

  it("cuts exactly 25 seconds as 0-10, 10-20 and 20-25", async () => {
    const root = await dir("fa-25");
    await writeFile(join(root, "a.wav"), spokenWav("", { leadS: 25 }));
    const { loaded } = await load(folderSource(root, { env: { PATH: "" } }), "a.wav");
    assert.deepEqual(
      loaded.views.map((v) => v.anchor),
      [
        { startS: 0, endS: 10 },
        { startS: 10, endS: 20 },
        { startS: 20, endS: 25 },
      ],
    );
  });

  it("brings 44.1 kHz stereo to 48 kHz mono", async () => {
    const root = await dir("fa-stereo");
    await writeFile(join(root, "s.wav"), spokenWav("ab", { rate: 44100, channels: 2, leadS: 1 }));
    const { loaded } = await load(folderSource(root, { env: { PATH: "" } }), "s.wav");
    assert.equal(loaded.views.length, 1);
    const wav = decodeWav(loaded.views[0]?.audio ?? new Uint8Array());
    assert.equal(wav.sampleRate, 48000);
    assert.equal(wav.channels.length, 1);
    assert.ok(Math.abs((wav.channels[0]?.length ?? 0) - 48000) < 10);
  });

  it("an empty WAV has no views", async () => {
    const root = await dir("fa-empty");
    await writeFile(join(root, "e.wav"), spokenWav(""));
    const { loaded } = await load(folderSource(root, { env: { PATH: "" } }), "e.wav");
    assert.deepEqual(loaded.views, []);
  });

  it("decodes other formats through the FFmpeg found on PATH (env option)", async () => {
    const root = await dir("fa-env");
    const bin = await dir("fa-bin");
    const log = join(bin, "log.txt");
    await standIn(bin, log);
    await writeFile(join(root, "a.mp3"), "not really mp3");
    await knownViews(folderSource(root, { env: { PATH: bin } }));
    assert.deepEqual((await readFile(log, "utf8")).trimEnd().split("\n"), FFMPEG_ARGS);
  });

  it("finds FFmpeg on the process PATH when no env is given", async () => {
    const root = await dir("fa-proc");
    const bin = await dir("fa-bin");
    const log = join(bin, "log.txt");
    await standIn(bin, log);
    await writeFile(join(root, "a.mp3"), "not really mp3");
    const source = folderSource(root);
    const saved = process.env.PATH;
    const savedVar = process.env.GROVEINDEX_FFMPEG;
    delete process.env.GROVEINDEX_FFMPEG;
    process.env.PATH = `${bin}${delimiter}${saved ?? ""}`;
    try {
      await knownViews(source);
    } finally {
      process.env.PATH = saved;
      if (savedVar !== undefined) process.env.GROVEINDEX_FFMPEG = savedVar;
    }
    assert.deepEqual((await readFile(log, "utf8")).trimEnd().split("\n"), FFMPEG_ARGS);
  });

  it("honours GROVEINDEX_FFMPEG and the ffmpeg option", async () => {
    const root = await dir("fa-named");
    const bin = await dir("fa-bin");
    const empty = await dir("fa-empty-path");
    const log = join(bin, "log.txt");
    const fake = await standIn(bin, log);
    await writeFile(join(root, "a.mp3"), "x");
    await knownViews(folderSource(root, { env: { PATH: empty, GROVEINDEX_FFMPEG: fake } }));
    await knownViews(folderSource(root, { ffmpeg: fake, env: { PATH: empty } }));
    const lines = (await readFile(log, "utf8")).trimEnd().split("\n");
    assert.deepEqual(lines, [...FFMPEG_ARGS, ...FFMPEG_ARGS]);
  });

  it("without FFmpeg a non-WAV file has no views while a WAV still does", async () => {
    const root = await dir("fa-none");
    const empty = await dir("fa-empty-path");
    await writeFile(join(root, "a.mp3"), "x");
    await writeFile(join(root, "b.wav"), spokenWav("hi", { leadS: 1 }));
    const source = folderSource(root, { env: { PATH: empty } });
    const mp3 = await load(source, "a.mp3");
    assert.deepEqual(mp3.loaded.views, []);
    assert.equal(Buffer.from(mp3.loaded.bytes).toString(), "x");
    assert.equal((await load(source, "b.wav")).loaded.views.length, 1);
  });

  it("a file FFmpeg or the WAV reader refuses loads with no views and says why", async () => {
    const root = await dir("fa-fail");
    const bin = await dir("fa-bin");
    await fakeFfmpeg(bin, { exitCode: 1 });
    await writeFile(join(root, "a.mp3"), "x");
    await writeFile(join(root, "c.wav"), spokenWav("hello", { leadS: 1 }).subarray(0, 30));
    const source = folderSource(root, { env: { PATH: bin } });
    for (const id of ["a.mp3", "c.wav"]) {
      const { loaded } = await load(source, id);
      assert.deepEqual(loaded.views, []);
      assert.equal(loaded.problem?.code, "decode_failed");
    }
  });

  it("loads images as one image view with media image", async () => {
    const root = await dir("fa-img");
    await mkdir(join(root, "x"));
    await writeFile(join(root, "x", "p.png"), "pixels");
    const source = folderSource(root, { env: { PATH: "" } });
    const [doc] = await source.list();
    assert.equal(doc?.fields?.media, "image");
    const { loaded } = await load(source, "x/p.png");
    assert.equal(loaded.views.length, 1);
    assert.equal(loaded.views[0]?.view, "");
    assert.equal(loaded.views[0]?.kind, undefined);
  });

  it("decodes a video example file's audio track through FFmpeg, never as an image", async () => {
    const root = await dir("fa-like-video");
    const bin = await dir("fa-bin-video");
    const log = join(bin, "log.txt");
    const ffmpeg = await standIn(bin, log);
    for (const name of ["clip.webm", "clip.mp4"]) {
      await writeFile(join(root, name), "container bytes");
      const example = await exampleFromFile(join(root, name), { ffmpeg });
      assert.ok("audio" in example, name);
      assert.equal(decodeWav(Buffer.from(example.audio, "base64")).sampleRate, 48000);
    }
  });

  it("decodes an audio example file as the folder does, through FFmpeg", async () => {
    const root = await dir("fa-like");
    const bin = await dir("fa-bin");
    const log = join(bin, "log.txt");
    const ffmpeg = await standIn(bin, log);
    await writeFile(join(root, "song.mp3"), "not really mp3");
    const example = await exampleFromFile(join(root, "song.mp3"), { ffmpeg });
    assert.ok("audio" in example);
    const wav = decodeWav(Buffer.from(example.audio, "base64"));
    assert.equal(wav.sampleRate, 48000);
    assert.equal(wav.channels.length, 1);
    assert.deepEqual((await readFile(log, "utf8")).trimEnd().split("\n"), FFMPEG_ARGS);
    const { loaded } = await load(folderSource(root, { ffmpeg }), "song.mp3");
    assert.deepEqual(
      Buffer.from(example.audio, "base64"),
      Buffer.from(loaded.views[0]?.audio ?? []),
    );
  });
});
