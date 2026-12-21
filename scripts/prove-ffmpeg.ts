import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  type FfmpegRun,
  decodeWithFfmpeg,
  encodeWav,
  resolveFfmpeg,
  runFfmpeg,
} from "../src/audio.ts";
import { GroveIndexError } from "../src/errors.ts";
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
  for (const [name, playlist] of Object.entries(playlists)) {
    await writeFile(path, playlist("segment.ts"));
    // Some versions refuse to auto-detect HLS under an mp4 extension.
    // Force each demuxer to test the protocol policy independently.
    const readSegment = (source: string, input?: Uint8Array): Promise<FfmpegRun> =>
      runFfmpeg(
        ffmpeg,
        [
          "-v",
          "error",
          "-f",
          name.toLowerCase(),
          "-i",
          source,
          "-map",
          "0:v:0",
          "-f",
          "mpegts",
          "pipe:1",
        ],
        { input },
      );
    const read = await readSegment(path);
    assert.equal(read.code, 0, name + read.stderr);
    assert.ok(read.stdout.length > 0);
    for (const reference of ["segment.ts", "file:///etc/passwd", "http://169.254.169.254/"]) {
      const input = Buffer.from(playlist(reference));
      await writeFile(path, input);
      try {
        const refused = await serverScope(() => readSegment("/input.mp4", input));
        assert.notEqual(refused.code, 0);
        assert.equal(refused.stdout.length, 0);
      } catch (e) {
        // Some FFmpeg versions return negative error numbers as high exit codes.
        assert.ok(
          e instanceof GroveIndexError &&
            e.code === "decode_failed" &&
            String(e.details.reason).startsWith("terminated"),
        );
      }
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
