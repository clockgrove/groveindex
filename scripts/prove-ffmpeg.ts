import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import {
  audioDecoders,
  decodeWithFfmpeg,
  encodeWav,
  resolveFfmpeg,
  runFfmpeg,
} from "../src/audio.ts";
import { GroveIndexError } from "../src/errors.ts";
import { ffmpegPathFor } from "../src/pieces.ts";
import { serverScope } from "../src/sandbox.ts";
import { decodeVideo } from "../src/video.ts";

const ffmpeg = resolveFfmpeg();
assert.ok(ffmpeg, "Install FFmpeg to run the Linux sandbox proof");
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
  if (*envp || argc < 3 || strcmp(argv[1], "-protocol_whitelist") || strcmp(argv[2], "file,pipe")) return 1;
  if (argc == 4 && !strcmp(argv[3], "exhaust")) {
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
    const result = await runFfmpeg(installed, []);
    assert.equal(result.code, 0);
    assert.equal(Buffer.from(result.stdout).toString(), "static\n");
    await assert.rejects(
      runFfmpeg(installed, ["exhaust"], { timeoutMs: 5000 }),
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
  const made = await runFfmpeg(ffmpeg, [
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
  const video = await serverScope(() => decodeVideo(ffmpeg, path));
  assert.equal(video.frames.length, 1);
  assert.deepEqual([...video.frames[0]!.image.slice(0, 4)], [137, 80, 78, 71]);
});

test("file,pipe permits nested local reads in HLS and concat, but the server hides host files", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "gi-playlist-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "input.mp4");
  const segment = join(dir, "segment.ts");
  const made = await runFfmpeg(ffmpeg, [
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
  const video = await serverScope(() => decodeVideo(ffmpeg, segment));
  assert.equal(video.frames.length, 1);
  assert.deepEqual([...video.frames[0]!.image.slice(0, 4)], [137, 80, 78, 71]);
  const frames = await mkdtemp(join(dir, "frames-"));
  const invalid = Buffer.from("not media");
  await writeFile(join(frames, "invalid.ts"), invalid);
  for (const [name, playlist] of Object.entries(playlists)) {
    await writeFile(path, playlist("segment.ts"));
    // Some versions refuse to auto-detect HLS under an mp4 extension.
    // Force each demuxer to test the protocol policy independently.
    const args = (source: string) => [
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
    const read = await runFfmpeg(ffmpeg, args(path));
    assert.equal(read.code, 0, name + read.stderr);
    assert.ok(read.stdout.length > 0);
    const bytesRead = async (input: Buffer): Promise<number[]> => {
      let stderr: string;
      try {
        const result = await serverScope(() =>
          runFfmpeg(ffmpeg, args("/input.mp4"), { input, outputDir: frames }),
        );
        assert.notEqual(result.code, 0);
        assert.equal(result.stdout.length, 0);
        stderr = result.stderr;
      } catch (e) {
        // Some FFmpeg versions return negative error numbers as high exit codes.
        assert.ok(e instanceof GroveIndexError && e.code === "decode_failed");
        assert.match(String(e.details.reason), /^terminated \(\d+\)$/);
        const cause = e.cause;
        assert.ok(
          cause && typeof cause === "object" && "stdoutBytes" in cause && "stderr" in cause,
        );
        assert.equal(cause.stdoutBytes, 0);
        assert.ok(typeof cause.stderr === "string");
        stderr = cause.stderr;
      }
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
        serverScope(() => decodeVideo(ffmpeg, path)),
        { code: "decode_failed" },
        name + " " + reference,
      );
    }
  }
});

test("server audio passes only bytes through FFmpeg pipes", async () => {
  const audio = await serverScope(() =>
    decodeWithFfmpeg(ffmpeg, encodeWav(new Float32Array(4800))),
  );
  assert.equal(Buffer.from(audio.slice(0, 4)).toString(), "RIFF");
});
