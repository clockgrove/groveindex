/**
 * `node bench/media/run.ts [--fixture] [--manifest p] [--clips dir] [--bars p] [--embedder scripted|siglip2]
 * [--models dir] [--clap htsat-unfused] [--clap-dtype fp32|q8] [--speech id]
 * [--scene-threshold n] [--json p]`. Syncs the clips through the index contract and measures words queries per
 * media kind. A bar slot that is not set prints "no bar set" and never fails; a set bar that is missed exits 1.
 */
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { parseArgs } from "node:util";
import type { Embedder } from "../../src/embedder.ts";
import {
  ScriptedAudioEmbedder,
  ScriptedEmbedder,
  ScriptedTranscriber,
} from "../../src/scripted.ts";
import { SPEECH_MODELS } from "../../src/speech.ts";
import type { Transcriber } from "../../src/transcriber.ts";
import { DOCS_URL, readSlots } from "../bars.ts";
import { formatMediaReport, missedMediaBars, runMediaBench } from "./bench.ts";
import { CLAP_DTYPES, CLAP_VARIANTS, type ClapDtype, type ClapVariant } from "./clap.ts";
import { fetchClips } from "./fetch.ts";
import { buildMediaFixture, fixtureFrame } from "./fixture.ts";
import { readMediaManifest } from "./manifest.ts";

import { cloudflareOptions, cloudflareRow } from "../cloudflare.ts";

const { values } = parseArgs({
  options: {
    ...cloudflareOptions,
    fixture: { type: "boolean", default: false },
    manifest: { type: "string", default: join(import.meta.dirname, "manifest.json") },
    clips: { type: "string", default: join(import.meta.dirname, "..", ".cache", "media") },
    bars: { type: "string" },
    embedder: { type: "string", default: "scripted" },
    models: { type: "string" },
    clap: { type: "string", default: "htsat-unfused" },
    "clap-dtype": { type: "string", default: "fp32" },
    speech: { type: "string", default: "whisper-large-v3-turbo" },
    "scene-threshold": { type: "string" },
    json: { type: "string" },
  },
});

const cloudflare = await cloudflareRow("media", values);
function refuse(message: string): never {
  console.error(message);
  process.exit(2);
}

const oneOf = (name: string, value: string, allowed: readonly string[]): void => {
  if (!allowed.includes(value))
    refuse(`--${name} must be one of ${allowed.join(", ")}, not "${value}"`);
};
oneOf("embedder", values.embedder as string, ["scripted", "siglip2"]);
oneOf("clap", values.clap as string, Object.keys(CLAP_VARIANTS));
oneOf("clap-dtype", values["clap-dtype"] as string, CLAP_DTYPES);
oneOf("speech", values.speech as string, SPEECH_MODELS);
const sceneThreshold =
  values["scene-threshold"] === undefined ? undefined : Number(values["scene-threshold"]);
if (sceneThreshold !== undefined && !Number.isFinite(sceneThreshold))
  refuse("--scene-threshold must be a number");
if (values.embedder === "siglip2" && values.models === undefined)
  refuse("--models is required with --embedder siglip2");

let embedder: Embedder;
let audio: Embedder;
let transcriber: Transcriber;
if (values.embedder === "siglip2") {
  const models = values.models as string;
  const { loadSiglip2 } = await import("../../src/siglip2.ts");
  const { loadClap } = await import("../../src/clap.ts");
  const { loadSpeech } = await import("../../src/speech.ts");
  embedder = await loadSiglip2(models);
  audio = await loadClap(models, CLAP_VARIANTS[values.clap as ClapVariant], {
    audioDtype: values["clap-dtype"] as ClapDtype,
  });
  transcriber = await loadSpeech(values.speech as string, models);
} else {
  embedder = new ScriptedEmbedder(768);
  audio = new ScriptedAudioEmbedder(512);
  transcriber = new ScriptedTranscriber({ segmentS: 2 });
}

const temps: string[] = [];
try {
  const slots = await readSlots(values.bars ?? DOCS_URL);
  let manifest;
  let dir: string;
  let ffmpeg: string | undefined;
  let env: NodeJS.ProcessEnv | undefined;
  if (values.fixture) {
    dir = await mkdtemp(join(tmpdir(), "groveindex-media-fixture-"));
    const empty = await mkdtemp(join(tmpdir(), "groveindex-media-path-"));
    temps.push(dir, empty);
    const built = await buildMediaFixture(dir);
    temps.push(built.standInDir);
    manifest = built.manifest;
    ffmpeg = built.ffmpeg;
    env = { PATH: empty };
  } else {
    manifest = await readMediaManifest(values.manifest as string);
    dir = await fetchClips(manifest.clips, values.clips as string);
  }
  const options = {
    manifest,
    dir,
    embedder,
    audio,
    transcriber,
    slots,
    ...(ffmpeg !== undefined && { ffmpeg }),
    ...(env !== undefined && { env }),
    ...(sceneThreshold !== undefined && { sceneThreshold }),
  };
  const report = await runMediaBench(options);
  for (const line of formatMediaReport(report)) console.log(line);
  const hosted =
    cloudflare &&
    (await runMediaBench({
      ...options,
      embedder: cloudflare.embedder,
      audio: undefined,
      embedQuery: true,
      encodeFrame: values.fixture ? fixtureFrame : undefined,
    }));
  if (hosted && cloudflare) {
    await cloudflare.save();
    console.log(`${cloudflare.label} (${cloudflare.requests} requests)`);
    for (const line of formatMediaReport(hosted)) console.log(line);
  }
  if (values.json) {
    await mkdir(dirname(values.json), { recursive: true });
    await writeFile(
      values.json,
      `${JSON.stringify(hosted ? { ...report, cloudflare: { label: cloudflare?.label, report: hosted } } : report, null, 2)}\n`,
    );
  }
  const missed = missedMediaBars(report);
  if (hosted) missed.push(...missedMediaBars(hosted));
  if (missed.length > 0) {
    console.error(
      `missed ${missed.length} bar(s): ${missed.map((l) => `${l.id} ${l.value.toFixed(3)} (bar ${l.bar?.op} ${l.bar?.value})`).join(", ")}`,
    );
    process.exitCode = 1;
  }
} finally {
  await Promise.all(temps.map((d) => rm(d, { recursive: true, force: true })));
}
