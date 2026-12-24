import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import {
  decodeAudio,
  type FfmpegResult,
  ffmpegRunner,
  type VideoFrame,
  videoFrames,
} from "@clockgrove/groveconvert/media";
import { GroveIndexError } from "../src/errors.ts";
import {
  audioDecoders,
  checkVideoOptions,
  mediaDocument,
  resolveFfmpeg,
  sandboxRunner,
} from "../src/media.ts";
import { ffmpegPathFor } from "../src/pieces.ts";
import { runSandbox, serverScope } from "../src/sandbox.ts";

const ffmpeg = resolveFfmpeg();
assert.ok(ffmpeg, "Install FFmpeg to run the Linux sandbox proof");

/** Runs FFmpeg on the host, to make a test's input. */
const make = (dir: string, args: readonly string[]): Promise<FfmpegResult> =>
  ffmpegRunner(ffmpeg)({
    input: { bytes: new Uint8Array() },
    args: () => args,
    outputDir: dir,
    maxOutputBytes: 1 << 26,
    timeoutMs: 30_000,
  });
const framesOf = async (path: string): Promise<VideoFrame[]> => {
  const frames: VideoFrame[] = [];
  for await (const f of videoFrames({ path }, { ffmpeg: sandboxRunner(ffmpeg) })) frames.push(f);
  return frames;
};
const playlists = {
  HLS: (url: string) => `#EXTM3U
#EXT-X-VERSION:3
#EXT-X-TARGETDURATION:1
#EXTINF:1,
${url}
#EXT-X-ENDLIST
`,
  concat: (url: string) => `ffconcat version 1.0
file '${url}'
`,
};

test("server discovery runs a static installation in the sandbox and prefers FFmpeg on PATH", async (t) => {
  const modelsDir = await mkdtemp(join(tmpdir(), "gi-discovery-"));
  t.after(() => rm(modelsDir, { recursive: true, force: true }));
  const installed = ffmpegPathFor(modelsDir);
  await mkdir(dirname(installed), { recursive: true });
  execFileSync("/usr/bin/cc", ["-static", "-x", "c", "-", "-o", installed], {
    input: `#include <errno.h>
#include <stdio.h>
#include <string.h>
#include <sys/mman.h>
int main(int argc, char **argv, char **envp) {
  if (*envp) return 1;
  if (argc == 2 && !strcmp(argv[1], "exhaust")) {
    for (int i = 0; i < 32; ++i) {
      if (mmap(NULL, 96 * 1024 * 1024, PROT_NONE, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0) == MAP_FAILED) {
        if (i == 0 || errno != ENOMEM) return 2;
        perror("mmap");
        return 1;
      }
    }
    return 0;
  }
  puts("static");
  return 0;
}`,
    env: { PATH: "/usr/bin", TMPDIR: modelsDir },
    timeout: 15_000,
  });
  const bin = join(modelsDir, "bin");
  await mkdir(bin);
  await writeFile(join(bin, "ffmpeg"), "#!/bin/sh\nexit 127\n", { mode: 0o755 });
  const options = { modelsDir, env: { PATH: "" } };
  assert.equal(resolveFfmpeg(options), installed);
  await serverScope(async () => {
    assert.equal(resolveFfmpeg(options), installed);
    assert.equal(resolveFfmpeg({ modelsDir, env: { PATH: bin } }), installed);
    assert.equal(audioDecoders(options)[1]?.path, installed);
    const result = await runSandbox(installed, []);
    assert.equal(result.code, 0);
    assert.equal(Buffer.from(result.stdout).toString(), "static\n");
    await assert.rejects(
      runSandbox(installed, ["exhaust"], { timeoutMs: 5000 }),
      (e) =>
        e instanceof GroveIndexError &&
        e.code === "decode_failed" &&
        e.details.reason === "out of memory" &&
        e.cause === "mmap: Cannot allocate memory\n",
    );
    assert.equal(resolveFfmpeg({ modelsDir }), ffmpeg);
    assert.equal(audioDecoders({ modelsDir })[1]?.path, ffmpeg);
  });
});

test("an MP4 titled Out of Memory decodes in server scope", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "gi-title-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "titled.mp4");
  const made = await make(dir, [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "color=size=64x64:duration=1",
    "-c:v",
    "mpeg2video",
    "-threads",
    "1",
    "-metadata",
    "title=Out of Memory",
    path,
  ]);
  assert.equal(made.code, 0, made.stderr);
  const frames = await serverScope(() => framesOf(path));
  assert.equal(frames.length, 1);
  assert.deepEqual([...frames[0]!.image.slice(0, 4)], [137, 80, 78, 71]);
});

test("a transport stream decodes, and file,pipe permits nested local reads in HLS and concat, but the server hides host files", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "gi-playlist-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "input.mp4");
  const segment = join(dir, "segment.ts");
  const made = await make(dir, [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "color=size=64x64:duration=1",
    "-c:v",
    "mpeg2video",
    "-threads",
    "1",
    "-f",
    "mpegts",
    segment,
  ]);
  assert.equal(made.code, 0, made.stderr);
  const frames = await serverScope(() => framesOf(segment));
  assert.equal(frames.length, 1);
  assert.deepEqual([...frames[0]!.image.slice(0, 4)], [137, 80, 78, 71]);
  const outputDir = await mkdtemp(join(dir, "frames-"));
  const invalid = Buffer.from("not media");
  await writeFile(join(outputDir, "invalid.ts"), invalid);
  for (const [name, playlist] of Object.entries(playlists)) {
    await writeFile(path, playlist("segment.ts"));
    // Some versions refuse to auto-detect HLS under an mp4 extension.
    // Force each demuxer to test the protocol policy independently.
    const args = (source: string) => [
      "-protocol_whitelist",
      "file,pipe",
      "-v",
      "debug",
      "-f",
      name.toLowerCase(),
      "-i",
      source,
      "-map",
      "0:v:0",
      "-f",
      "mpegts",
      "pipe:1",
    ];
    const copy = join(dir, `${name}.ts`);
    const read = await make(dir, [...args(path).slice(0, -1), copy]);
    assert.equal(read.code, 0, name + read.stderr);
    assert.ok((await stat(copy)).size > 0);
    const bytesRead = async (input: Buffer): Promise<number[]> => {
      const { code, stdout, stderr } = await serverScope(() =>
        runSandbox(ffmpeg, args("/input.mp4"), { input, outputDir }),
      );
      assert.notEqual(code, 0);
      assert.equal(stdout.length, 0);
      return Array.from(stderr.matchAll(/Statistics: (\d+) bytes read/g), (m) => Number(m[1]));
    };
    // A successful nested read followed by a decode failure reports two AVIO contexts.
    const control = Buffer.from(playlist("frames/invalid.ts"));
    assert.deepEqual(await bytesRead(control), [invalid.length, control.length], name);
    for (const reference of ["segment.ts", "file:///etc/passwd", "http://169.254.169.254/"]) {
      const input = Buffer.from(playlist(reference));
      await writeFile(path, input);
      assert.deepEqual(await bytesRead(input), [input.length], name + " " + reference);
      await assert.rejects(
        serverScope(() => framesOf(path)),
        /^ConvertError: FFmpeg could not decode the video/,
        name + " " + reference,
      );
    }
  }
});

test("the server reads compressed audio in the sandbox", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "gi-audio-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "tone.flac");
  const made = await make(dir, ["-v", "error", "-f", "lavfi", "-i", "sine=duration=1", path]);
  assert.equal(made.code, 0, made.stderr);
  const { samples } = await serverScope(async () =>
    decodeAudio(
      { bytes: await readFile(path) },
      { ffmpeg: sandboxRunner(ffmpeg), sampleRate: 48_000 },
    ),
  );
  assert.equal(samples.length, 48_000);
  assert.ok(samples.some((v) => Math.abs(v) > 0.05));
});

test("sound whose rate and channels change midway is the same in parts as whole", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "gi-midway-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const halves = [];
  for (const [rate, channels] of [
    [44_100, 1],
    [48_000, 2],
  ]) {
    const path = join(dir, `${rate}.aac`);
    const tone = `sine=frequency=${rate! / 100}:duration=15`;
    const args = ["-f", "lavfi", "-i", tone, "-ar", `${rate}`, "-ac", `${channels}`, path];
    assert.equal((await make(dir, args)).code, 0);
    halves.push(await readFile(path));
  }
  const path = join(dir, "both.aac");
  await writeFile(path, Buffer.concat(halves));
  const views = (partS: number) =>
    serverScope(async () => {
      const { views, problem } = await mediaDocument("audio", { path }, checkVideoOptions(), partS);
      assert.equal(problem, undefined);
      return views.map(({ view, anchor, sha256 }) => ({ view, anchor, sha256 }));
    });
  const whole = await views(1800);
  assert.ok(whole.length >= 3);
  assert.deepEqual(await views(10), whole);
});
