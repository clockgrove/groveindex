import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { promisify } from "node:util";
import { type Bar, parseSlots, readSlots } from "../../bench/bars.ts";
import {
  formatMediaReport,
  MEDIA_MEASURES,
  type MediaReport,
  missedMediaBars,
  runMediaBench,
  slotId,
} from "../../bench/media/bench.ts";
import { buildMediaFixture } from "../../bench/media/fixture.ts";
import { checkMediaManifest, MEDIA_KINDS } from "../../bench/media/manifest.ts";
import {
  ScriptedAudioEmbedder,
  ScriptedEmbedder,
  ScriptedTranscriber,
} from "../../src/scripted.ts";

const run = promisify(execFile);
const ids = MEDIA_KINDS.flatMap((k) => MEDIA_MEASURES.map((m) => slotId(k, m)));
const bar = (id: string, op: Bar["op"], value: number): Bar => ({
  id,
  op,
  value,
  unit: "",
  where: "dispatch",
});
const slotsOf = (set: Record<string, Bar> = {}) =>
  new Map<string, Bar | null>(ids.map((id) => [id, set[id] ?? null]));
const barsFile = (rows: Record<string, string>) =>
  [
    "| Id | Measure | Bar | Where |",
    "| -- | -- | -- | -- |",
    ...ids.map((id) => `| ${id} | ${id} | ${rows[id] ?? ">= 0"} | dispatch |`),
  ].join("\n");

describe("bar slots", () => {
  it("reads set bars and `not set` slots, and skips other rows", () => {
    const slots = parseSlots(
      [
        "| Id | Measure | Bar | Where |",
        "| -- | -- | -- | -- |",
        "| a-one | x | >= 0.85 | dispatch |",
        "| a-two | x | not set | dispatch |",
        "| a-three | x | soon | dispatch |",
      ].join("\n"),
    );
    assert.deepEqual([...slots.keys()], ["a-one", "a-two"]);
    assert.equal(slots.get("a-one")?.value, 0.85);
    assert.equal(slots.get("a-two"), null);
  });

  it("docs/bench.md holds a slot for every media kind and measure", async () => {
    const slots = await readSlots();
    for (const id of ids) assert.ok(slots.has(id), id);
  });
});

// The scripted transcriber emits one segment per non-empty line a clip says: the fixture's sound clips yield 3, its speech clips 6, and video has no audio views.
const EXPECTED_SEGMENTS = { sound: 3, speech: 6, video: 0 };

describe("the media bench on the fixture", () => {
  let dir: string;
  let standIn: string;
  let empty: string;
  let manifest: Awaited<ReturnType<typeof buildMediaFixture>>["manifest"];
  let ffmpeg: string;
  const measure = (slots: Map<string, Bar | null>): Promise<MediaReport> =>
    runMediaBench({
      manifest,
      dir,
      embedder: new ScriptedEmbedder(768),
      audio: new ScriptedAudioEmbedder(512),
      transcriber: new ScriptedTranscriber({ segmentS: 2 }),
      ffmpeg,
      env: { PATH: empty },
      slots,
    });
  let report: MediaReport;
  const line = (id: string) => report.lines.find((l) => l.id === id);

  before(async () => {
    dir = await mkdtemp(join(tmpdir(), "bench-media-"));
    empty = await mkdtemp(join(tmpdir(), "bench-media-path-"));
    const built = await buildMediaFixture(dir);
    ({ manifest, ffmpeg } = built);
    standIn = built.standInDir;
    report = await measure(slotsOf());
  });
  after(() =>
    Promise.all([dir, empty, standIn].map((d) => rm(d, { recursive: true, force: true }))),
  );

  it("builds a sound manifest", () => {
    assert.deepEqual(checkMediaManifest(manifest), []);
  });

  it("measures recall, rank and moment accuracy per kind", () => {
    const expected: Record<string, [number, number]> = {
      "media-sound-recall10": [1, 3],
      "media-sound-mrr": [1, 3],
      "media-sound-moment": [2 / 3, 3],
      "media-speech-recall10": [1, 3],
      "media-speech-mrr": [1, 3],
      "media-speech-moment": [2 / 3, 3],
      "media-video-recall10": [1, 4],
      "media-video-mrr": [19 / 24, 4],
      "media-video-moment": [1, 4],
    };
    for (const [id, [value, count]] of Object.entries(expected)) {
      assert.ok(Math.abs((line(id)?.value ?? NaN) - value) < 1e-9, id);
      assert.equal(line(id)?.count, count, id);
    }
    assert.ok(report.sync.written > 0);
    assert.equal(report.queries.length, manifest.queries.length);
  });

  it("measures transcription time, memory and segments per clip kind", () => {
    const sp = report.speech;
    assert.equal(sp.audioMinutes, report.sync.transcribedS / 60);
    assert.ok(sp.transcribeS >= 0);
    assert.ok(sp.peakRssBytes > 0);
    assert.deepEqual(Object.keys(sp.segmentsByKind), [...MEDIA_KINDS]);
    assert.equal(sp.soundSegments, sp.segmentsByKind.sound);
    assert.deepEqual(sp.segmentsByKind, EXPECTED_SEGMENTS);
    const text = formatMediaReport(report).join("\n");
    assert.match(text, /^transcription [\d.]+ s for [\d.]+ audio min: [\d.]+ s per audio minute$/m);
    assert.match(text, /^peak resident memory \d+ MB$/m);
    assert.match(text, /^transcript segments on sound clips: \d+ \(speech \d+, video \d+\)$/m);
  });

  it("reports an empty slot as no bar set and never fails on it", () => {
    assert.ok(report.lines.every((l) => l.status === "no bar set"));
    assert.deepEqual(missedMediaBars(report), []);
    assert.ok(
      formatMediaReport(report).some(
        (l) => l.includes("media-sound-recall10") && l.endsWith("no bar set"),
      ),
    );
  });

  it("passes a met bar and misses a missed one", async () => {
    const r = await measure(
      slotsOf({
        "media-sound-recall10": bar("media-sound-recall10", ">=", 0.5),
        "media-video-mrr": bar("media-video-mrr", ">=", 0.99),
      }),
    );
    assert.equal(r.lines.find((l) => l.id === "media-sound-recall10")?.status, "pass");
    assert.deepEqual(
      missedMediaBars(r).map((l) => l.id),
      ["media-video-mrr"],
    );
    assert.ok(formatMediaReport(r).some((l) => l.includes("bar >= 0.99") && l.endsWith("miss")));
  });

  it("refuses a config without a slot for every kind and measure", async () => {
    const slots = slotsOf();
    slots.delete("media-speech-moment");
    await assert.rejects(measure(slots), /media-speech-moment/);
  });
});

describe("the media bench CLI", () => {
  let tmp: string;
  const cli = async (bars?: string) => {
    const args = ["bench/media/run.ts", "--fixture", ...(bars ? ["--bars", bars] : [])];
    return run(process.execPath, args).then(
      (r) => ({ code: 0, ...r }),
      (e: { code: number; stdout: string; stderr: string }) => e,
    );
  };
  before(async () => {
    tmp = await mkdtemp(join(tmpdir(), "bench-media-cli-"));
  });
  after(() => rm(tmp, { recursive: true, force: true }));

  it("exits 0 when every set bar is met", async () => {
    const path = join(tmp, "met.md");
    await writeFile(path, barsFile({ "media-video-mrr": ">= 0.5" }));
    const r = await cli(path);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /media-video-mrr .*pass/);
  });

  it("exits 1 naming a missed bar", async () => {
    const path = join(tmp, "missed.md");
    await writeFile(path, barsFile({ "media-video-mrr": ">= 0.99" }));
    const r = await cli(path);
    assert.equal(r.code, 1);
    assert.match(r.stdout, /media-video-mrr .*miss/);
    assert.match(r.stderr, /media-video-mrr/);
  });

  it("exits 0 and says no bar set when every slot is empty", async () => {
    const path = join(tmp, "empty.md");
    await writeFile(path, barsFile(Object.fromEntries(ids.map((id) => [id, "not set"]))));
    const r = await cli(path);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /no bar set/);
  });

  it("refuses an unknown clap variant with exit 2", async () => {
    const r = await run(process.execPath, [
      "bench/media/run.ts",
      "--fixture",
      "--clap",
      "nope",
    ]).catch((e) => e);
    assert.equal(r.code, 2);
  });
});
