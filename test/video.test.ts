import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { audioDecoders, decodeWav, resolveFfmpeg } from "../src/audio.ts";
import { folderSource } from "../src/folder.ts";
import type { Source } from "../src/source.ts";
import { parseProbe, parseShowinfo, selectFilter } from "../src/video.ts";
import { cleanup, tempDir } from "./helpers/fixture.ts";
import { type StandInVideo, videoStandIn } from "./helpers/video.ts";
import { spokenWav } from "./helpers/wav.ts";

const dirs: string[] = [];
async function dir(name: string): Promise<string> {
  const d = await tempDir(name);
  dirs.push(d);
  return d;
}

const filterOf = (calls: string[][]): string => {
  const call = calls.find((a) => a.includes("-vf"));
  return call?.[call.indexOf("-vf") + 1] ?? "";
};
const text = (b: Uint8Array | undefined) => new TextDecoder().decode(b);
const CLIP: StandInVideo = {
  durationS: 25,
  video: true,
  speech: "hello there",
  frames: [
    { t: 0, caption: "red lantern on a porch" },
    { t: 4.5, caption: "blue boat at a pier" },
    { t: 14.5, caption: "snowy road" },
  ],
};

async function setup(
  videos: Record<string, StandInVideo>,
  o: Parameters<typeof folderSource>[1] = {},
) {
  const root = await dir("video-root");
  const stand = await videoStandIn(videos);
  dirs.push(stand.dir);
  for (const name of Object.keys(videos)) await writeFile(join(root, name), "container bytes");
  const source = folderSource(root, { ffmpeg: stand.ffmpeg, ...o });
  return { root, stand, source };
}

async function load(source: Source, id: string) {
  const doc = (await source.list()).find((d) => d.id === id);
  assert.ok(doc, id);
  return { doc, loaded: await source.load(doc) };
}

describe("video files in a folder source", () => {
  after(() => cleanup(...dirs));

  it("lists a video with media video and an audio file as audio", async () => {
    const { root, source } = await setup({ "clip.mp4": CLIP });
    await writeFile(join(root, "talk.wav"), spokenWav("hi"));
    await writeFile(join(root, "photo.png"), "png");
    const docs = await source.list();
    assert.deepEqual(
      docs.map((d) => [d.id, d.fields?.media]),
      [
        ["clip.mp4", "video"],
        ["photo.png", "image"],
        ["talk.wav", "audio"],
      ],
    );
    assert.match(docs[0]?.version ?? "", /^\d+:[\d.]+:scene=0.4:every=10$/);
  });

  it("sets the scene threshold within 0.3 to 0.5 by default, with a floor", async () => {
    const { stand, source } = await setup({ "clip.mp4": CLIP });
    await load(source, "clip.mp4");
    const calls = await stand.log();
    const vf = filterOf(calls);
    assert.ok(vf.includes("gt(scene,0.4)"), vf);
    assert.ok(vf.includes("isnan(prev_selected_t)"), vf);
    assert.ok(vf.includes("gte(t-prev_selected_t,10)"), vf);
    assert.ok(vf.includes("showinfo"), vf);
    assert.equal(calls.length, 3);
    for (const a of calls) assert.equal(a[a.indexOf("-i") + 1]?.endsWith("clip.mp4"), true);
  });

  it("takes the threshold and the floor as options, which change the version and hash", async () => {
    const base = await setup({ "clip.mp4": CLIP });
    const tuned = await setup({ "clip.mp4": CLIP }, { sceneThreshold: 0.35, frameEveryS: 4 });
    await load(tuned.source, "clip.mp4");
    const vf = filterOf(await tuned.stand.log());
    assert.ok(vf.includes("gt(scene,0.35)") && vf.includes("gte(t-prev_selected_t,4)"), vf);
    const a = await load(base.source, "clip.mp4");
    const b = await load(tuned.source, "clip.mp4");
    assert.notEqual(a.loaded.sha256, b.loaded.sha256);
    assert.match(b.doc.version, /:scene=0.35:every=4$/);
  });

  it("rejects out-of-range options when the source is made", () => {
    for (const bad of [
      { sceneThreshold: 0 },
      { sceneThreshold: 1 },
      { sceneThreshold: Number.NaN },
      { frameEveryS: 0 },
      { frameEveryS: -1 },
      { frameEveryS: Number.POSITIVE_INFINITY },
    ]) {
      assert.throws(
        () => folderSource("/nowhere", bad),
        (e: { code?: string }) => e.code === "invalid_input",
      );
    }
  });

  it("makes frame views that run to the next frame, and the last to the duration", async () => {
    const { source } = await setup({ "clip.mp4": CLIP });
    const { loaded } = await load(source, "clip.mp4");
    const frames = loaded.views.filter((v) => v.view.startsWith("f"));
    assert.deepEqual(
      frames.map((v) => [v.view, v.kind ?? "image", text(v.image), v.anchor]),
      [
        ["f0", "image", "red lantern on a porch", { startS: 0, endS: 4.5 }],
        ["f1", "image", "blue boat at a pier", { startS: 4.5, endS: 14.5 }],
        ["f2", "image", "snowy road", { startS: 14.5, endS: 25 }],
      ],
    );
  });

  it("runs the last frame to its own time when the duration is unknown", async () => {
    const { source } = await setup({
      "clip.mp4": {
        video: true,
        frames: [
          { t: 0, caption: "a" },
          { t: 3, caption: "b" },
        ],
      },
    });
    const { loaded } = await load(source, "clip.mp4");
    assert.deepEqual(
      loaded.views.map((v) => v.anchor),
      [
        { startS: 0, endS: 3 },
        { startS: 3, endS: 3 },
      ],
    );
  });

  it("cuts the audio into windows from 0 after the frames", async () => {
    const { source } = await setup({ "clip.mp4": { ...CLIP, speech: "hello", leadS: 12 } });
    const { loaded } = await load(source, "clip.mp4");
    const audio = loaded.views.filter((v) => v.kind === "audio");
    assert.deepEqual(
      audio.map((v) => [
        v.view,
        (v.anchor as { startS: number }).startS,
        (v.anchor as { endS: number }).endS,
      ]),
      [
        ["w0", 0, 10],
        ["w1", 10, (12 * 48000 + 5) / 48000],
      ],
    );
    assert.equal(decodeWav(audio[0]?.audio ?? new Uint8Array()).sampleRate, 48000);
    assert.deepEqual(
      loaded.views.map((v) => v.view),
      ["f0", "f1", "f2", "w0", "w1"],
    );
  });

  it("makes frames only for a video with no audio stream, and audio only without video", async () => {
    const { source, stand } = await setup({
      "silent.mp4": { ...CLIP, speech: undefined },
      "radio.mkv": { durationS: 3, video: false, cover: true, speech: "on air" },
    });
    const silent = await load(source, "silent.mp4");
    assert.deepEqual(
      silent.loaded.views.map((v) => v.view),
      ["f0", "f1", "f2"],
    );
    const calls = await stand.log();
    assert.equal(calls.filter((a) => a.includes("0:a:0")).length, 0);
    const radio = await load(source, "radio.mkv");
    assert.deepEqual(
      radio.loaded.views.map((v) => v.view),
      ["w0"],
    );
  });

  it("loads a file FFmpeg does not know with no views, and says why", async () => {
    const { root, source } = await setup({ "clip.mp4": CLIP });
    await writeFile(join(root, "other.mp4"), "x");
    const doc = (await source.list()).find((d) => d.id === "other.mp4");
    assert.ok(doc);
    const loaded = await source.load(doc);
    assert.deepEqual(loaded.views, []);
    assert.equal(loaded.problem?.code, "decode_failed");
  });

  it("loads a video with no views, marked in its version, when no FFmpeg is found", async () => {
    const root = await dir("video-none");
    const empty = await dir("video-path");
    await writeFile(join(root, "clip.mp4"), "container bytes");
    const source = folderSource(root, { env: { PATH: empty } });
    const { doc, loaded } = await load(source, "clip.mp4");
    assert.match(doc.version, /:no-ffmpeg$/);
    assert.deepEqual(loaded.views, []);
    assert.equal(doc.fields?.media, "video");
  });

  it("treats a .mjs FFmpeg path as found and reports video in its formats", async () => {
    const stand = await videoStandIn({});
    dirs.push(stand.dir);
    assert.equal(resolveFfmpeg({ ffmpeg: stand.ffmpeg }), stand.ffmpeg);
    assert.equal(resolveFfmpeg({ ffmpeg: join(stand.dir, "missing.mjs") }), null);
    assert.equal(
      audioDecoders({ ffmpeg: stand.ffmpeg })[1]?.formats,
      "video and every audio format but WAV",
    );
    await mkdir(join(stand.dir, "d.mjs"));
    assert.equal(resolveFfmpeg({ ffmpeg: join(stand.dir, "d.mjs") }), null);
  });
});

describe("FFmpeg output parsing", () => {
  it("reads each frame time from showinfo lines", () => {
    const stderr = [
      "Input #0, mov,mp4, from 'a.mp4':",
      "[Parsed_showinfo_1 @ 0x5581] config in time_base: 1/12800, frame_rate: 25/1",
      "[Parsed_showinfo_1 @ 0x5581] n:   0 pts:      0 pts_time:0       duration:    512 duration_time:0.04    fmt:yuv420p",
      "[Parsed_showinfo_1 @ 0x5581] n:   1 pts:  57600 pts_time:4.5     duration:    512 duration_time:0.04    fmt:yuv420p",
      "[Parsed_showinfo_1 @ 0x5581] n:  12 pts: 1.2e+06 pts_time:1.25e+02 duration:1 fmt:yuv420p",
      "frame=    3 fps=0.0 q=-0.0 Lsize=N/A time=00:00:14.50",
    ].join("\n");
    assert.deepEqual(parseShowinfo(stderr), [0, 4.5, 125]);
  });

  it("builds the select expression", () => {
    assert.equal(
      selectFilter(0.4, 10),
      "select='gt(scene,0.4)+isnan(prev_selected_t)+gte(t-prev_selected_t,10)',showinfo,scale='min(512,iw)':-2",
    );
  });

  it("reads the duration and streams, ignoring cover art", () => {
    assert.deepEqual(
      parseProbe(
        "Input #0, x\n  Duration: 01:02:03.50, start: 0\n  Stream #0:0: Audio: mp3\n  Stream #0:1: Video: mjpeg (attached pic)\n",
      ),
      { durationS: 3723.5, video: false, audio: true },
    );
    assert.deepEqual(
      parseProbe("Input #0, x\n  Duration: N/A\n  Stream #0:0[0x1](und): Video: h264"),
      {
        video: true,
        audio: false,
      },
    );
  });
});
