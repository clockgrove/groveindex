import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { gzipSync } from "node:zlib";
import { audioDecoders, decodeAudio, FFMPEG_ARGS, resolveFfmpeg } from "../src/audio.ts";
import {
  BASELINE_PINS,
  type BaselinePins,
  installedFfmpegPath,
  setupBaseline,
} from "../src/baseline.ts";
import { pendingSource, syncSource } from "../src/contract.ts";
import { GroveIndexError } from "../src/errors.ts";
import { FOLDER_FIELDS, folderSource } from "../src/folder.ts";
import { LocalIndex } from "../src/local.ts";
import type { ModelManifest } from "../src/model-manifest.ts";
import { ScriptedAudioEmbedder, ScriptedEmbedder } from "../src/scripted.ts";
import { cleanup, tempDir } from "./helpers/fixture.ts";
import { videoStandIn } from "./helpers/video.ts";
import { fakeFfmpeg } from "./helpers/ffmpeg.ts";
import { spokenWav } from "./helpers/wav.ts";

const sha = (b: string | Buffer) => createHash("sha256").update(b).digest("hex");
const PLATFORM = { platform: "linux", arch: "x64" };
const dirs: string[] = [];
const dir = async (name: string) => {
  const d = await tempDir(name);
  dirs.push(d);
  return d;
};

const files: Record<string, Buffer> = {};
let server: Server;
let base = "";
before(async () => {
  server = createServer((req, res) => {
    const body = files[req.url ?? ""];
    res.statusCode = body === undefined ? 404 : 200;
    res.end(body);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(async () => {
  server.close();
  await cleanup(...dirs);
});

function model(id: string): ModelManifest {
  const content = Buffer.from(`${id}-weights`);
  files[`/${id}/resolve/${"b".repeat(40)}/w.bin`] = content;
  return {
    id,
    repo: id,
    revision: "b".repeat(40),
    primaryBase: base,
    mirrorBase: base,
    files: [{ path: "w.bin", sha256: sha(content), bytes: content.length }],
  };
}

/** Pins whose FFmpeg build is `script`, served gzipped from the loopback server. */
function pins(script: Buffer): BaselinePins {
  const tess = Buffer.from("fake-tessdata");
  const browser = Buffer.from("fake-browser");
  const gz = gzipSync(script);
  files["/tess"] = tess;
  files["/ffmpeg-linux-x64.gz"] = gz;
  return {
    models: { siglip2: model("siglip2"), clap: model("clap"), whisper: model("whisper") },
    ocr: { ...BASELINE_PINS.ocr, url: `${base}/tess`, sha256: sha(tess), bytes: tess.length },
    ffmpeg: {
      release: "b6.1.1",
      base,
      builds: {
        "linux-x64": {
          gzSha256: sha(gz),
          gzBytes: gz.length,
          sha256: sha(script),
          bytes: script.length,
        },
      },
    },
    browser: {
      version: "161.0.8219.4",
      builds: {
        "linux-x64": {
          executable: "shell/chrome-headless-shell",
          sha256: sha(browser),
          bytes: browser.length,
        },
      },
    },
  };
}

describe("the FFmpeg that gidx setup installs", { skip: process.platform === "win32" }, () => {
  it("decodes non-WAV audio with no FFmpeg on PATH", async () => {
    const stand = await dir("fb-stand");
    const log = join(stand, "log.txt");
    const known = join(stand, "known.wav");
    await writeFile(known, spokenWav("known clip"));
    const script = await readFile(await fakeFfmpeg(stand, { log, out: known }));

    const models = await dir("fb-models");
    const p = pins(script);
    const ready = await setupBaseline({
      modelsDir: models,
      platform: PLATFORM,
      pins: p,
      installBrowser: async (_args, env) => {
        const target = join(env.PLAYWRIGHT_BROWSERS_PATH ?? "", "shell/chrome-headless-shell");
        await mkdir(join(target, ".."), { recursive: true });
        await writeFile(target, "fake-browser");
      },
    });
    assert.equal(ready.pieces.ffmpeg.installed, true);
    const installed = installedFfmpegPath(models, PLATFORM, p);
    assert.equal(existsSync(installed), true);
    assert.equal(existsSync(log), false);

    const emptyPath = await dir("fb-empty-path");
    const env = { PATH: emptyPath };
    // the default pins name the same path for this platform and release
    assert.equal(installed, installedFfmpegPath(models));
    assert.equal(resolveFfmpeg({ env, modelsDir: models }), installed);
    assert.deepEqual(
      audioDecoders({ env, modelsDir: models }).find((d) => d.name === "ffmpeg"),
      {
        name: "ffmpeg",
        found: true,
        path: installed,
        formats: "video and every audio format but WAV",
      },
    );
    const onPath = await dir("fb-on-path");
    const first = await fakeFfmpeg(onPath);
    assert.equal(resolveFfmpeg({ env: { PATH: onPath }, modelsDir: models }), first);

    const root = await dir("fb-root");
    await writeFile(join(root, "a.mp3"), "not really mp3");
    const index = await LocalIndex.open({
      dir: await dir("fb-index"),
      embedder: new ScriptedEmbedder(),
      spaces: [new ScriptedAudioEmbedder()],
      fields: FOLDER_FIELDS,
    });
    try {
      const source = folderSource(root, { env, modelsDir: models });
      const pending = await pendingSource(index, source);
      assert.equal(pending.audio, 1);
      await syncSource(index, source);
    } finally {
      index.close();
    }
    const lines = (await readFile(log, "utf8")).trimEnd().split("\n");
    assert.ok(lines.length >= FFMPEG_ARGS.length);
    assert.deepEqual(lines.slice(0, FFMPEG_ARGS.length), FFMPEG_ARGS);
  });

  it("decodes video with no FFmpeg on PATH", async () => {
    const stand = await videoStandIn({
      "clip.mp4": {
        durationS: 12,
        video: true,
        speech: "hello there",
        frames: [
          { t: 0, caption: "red lantern" },
          { t: 5, caption: "blue boat" },
        ],
      },
    });
    dirs.push(stand.dir);
    const wrapper = Buffer.from(`#!/bin/sh\nexec "${process.execPath}" "${stand.ffmpeg}" "$@"\n`);
    const models = await dir("fb-vmodels");
    const p = pins(wrapper);
    await setupBaseline({
      modelsDir: models,
      platform: PLATFORM,
      pins: p,
      installBrowser: async (_args, env) => {
        const target = join(env.PLAYWRIGHT_BROWSERS_PATH ?? "", "shell/chrome-headless-shell");
        await mkdir(join(target, ".."), { recursive: true });
        await writeFile(target, "fake-browser");
      },
    });
    assert.equal((await stand.log()).length, 0);

    const env = { PATH: await dir("fb-vempty-path") };
    const root = await dir("fb-vroot");
    await writeFile(join(root, "clip.mp4"), "container bytes");
    const source = folderSource(root, { env, modelsDir: models });
    const doc = (await source.list()).find((d) => d.id === "clip.mp4");
    assert.ok(doc);
    assert.doesNotMatch(doc.version, /no-ffmpeg/);
    const loaded = await source.load(doc);
    const frames = loaded.views.filter((v) => v.view.startsWith("f"));
    assert.equal(frames.length, 2);
    assert.ok(loaded.views.some((v) => v.kind === "audio"));
    assert.ok((await stand.log()).length > 0);

    const index = await LocalIndex.open({
      dir: await dir("fb-vindex"),
      embedder: new ScriptedEmbedder(),
      spaces: [new ScriptedAudioEmbedder()],
      fields: FOLDER_FIELDS,
    });
    try {
      await syncSource(index, source);
    } finally {
      index.close();
    }
  });

  it("without the installed build, a non-WAV file names the piece and gidx setup", async () => {
    const env = { PATH: await dir("fb-empty-path") };
    const models = await dir("fb-no-models");
    assert.equal(resolveFfmpeg({ env, modelsDir: models }), null);
    await assert.rejects(decodeAudio(new Uint8Array([1, 2, 3]), { ffmpeg: null }), (e) => {
      assert.ok(e instanceof GroveIndexError);
      assert.equal(e.code, "decode_failed");
      assert.match(e.message, /gidx setup/);
      assert.match(e.message, /FFmpeg/);
      assert.match(e.hint ?? "", /gidx setup/);
      assert.equal(e.details?.reason, "decoder_missing");
      assert.equal(e.details?.piece, "ffmpeg");
      assert.equal(e.details?.setup, "gidx setup");
      assert.equal(e.details?.mcpTool, "setup");
      return true;
    });
  });
});
