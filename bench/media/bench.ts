/** The media bench: sync a folder of clips through the index contract, then measure words queries. */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { IndexHit } from "../../src/contract/find.ts";
import type { SyncWritten } from "../../src/contract/sync.ts";
import { syncSource } from "../../src/sync-source.ts";
import type { Embedder } from "../../src/embedder.ts";
import { FOLDER_FIELDS, folderSource } from "../../src/folder.ts";
import { openIndex } from "../../src/open-index.ts";
import { type Source, sha256Hex, viewBytes, viewKind, viewSha256 } from "../../src/source.ts";
import { type AudioInput, encodeWav, type Transcriber } from "@clockgrove/groveconvert/media";
import { type Bar, passes } from "../bars.ts";
import { MEDIA_KINDS, type MediaKind, type MediaManifest } from "./manifest.ts";

export const MEDIA_MEASURES = ["recall10", "mrr", "moment"] as const;
export type MediaMeasure = (typeof MEDIA_MEASURES)[number];
export const slotId = (kind: MediaKind, measure: MediaMeasure): string =>
  `media-${kind}-${measure}`;

export interface MeasureLine {
  id: string;
  kind: MediaKind;
  measure: MediaMeasure;
  value: number;
  /** Queries for recall10 and mrr; judged clips found for moment. */
  count: number;
  bar: Bar | null;
  status: "pass" | "miss" | "no bar set";
}

export interface QueryRow {
  id: string;
  kind: MediaKind;
  recall: number;
  rr: number;
  momentsHit: number;
  momentsFound: number;
}

export interface SpeechMeasures {
  /** Wall seconds spent inside the transcriber. */
  transcribeS: number;
  audioMinutes: number;
  secondsPerAudioMinute: number;
  peakRssBytes: number;
  /** Transcript segments the transcriber emitted on the `sound` clips. */
  soundSegments: number;
  segmentsByKind: Record<MediaKind, number>;
}

export interface MediaReport {
  sync: SyncWritten;
  speech: SpeechMeasures;
  lines: MeasureLine[];
  queries: QueryRow[];
}

export interface MediaBenchOptions {
  manifest: MediaManifest;
  dir: string;
  embedder: Embedder;
  audio?: Embedder;
  embedQuery?: boolean;
  encodeFrame?: (caption: Uint8Array) => Uint8Array;
  transcriber: Transcriber;
  ffmpeg?: string;
  env?: NodeJS.ProcessEnv;
  sceneThreshold?: number;
  slots: Map<string, Bar | null>;
  onRanking?: (hits: IndexHit[]) => void;
}

const mean = (xs: number[]): number =>
  xs.length === 0 ? 0 : xs.reduce((a, b) => a + b, 0) / xs.length;

export async function runMediaBench(o: MediaBenchOptions): Promise<MediaReport> {
  for (const kind of MEDIA_KINDS)
    for (const measure of MEDIA_MEASURES)
      if (!o.slots.has(slotId(kind, measure)))
        throw new Error(
          `the bars hold no slot ${slotId(kind, measure)}: add a row for every media kind and measure`,
        );

  const work = await mkdtemp(join(tmpdir(), "groveindex-media-bench-"));
  const folder = folderSource(o.dir, {
    ...(o.ffmpeg !== undefined && { ffmpeg: o.ffmpeg }),
    ...(o.env !== undefined && { env: o.env }),
    ...(o.sceneThreshold !== undefined && { sceneThreshold: o.sceneThreshold }),
  });
  const kinds = new Map(o.manifest.clips.map((c) => [c.file, c.kind]));
  // The index receives each clip re-decoded from the sync wire, so a clip is recognised by its hash.
  const owner = new Map<string, MediaKind>();
  const source: Source = {
    ...folder,
    async load(item) {
      const loaded = await folder.load(item);
      if (o.encodeFrame)
        for (const v of loaded.views) {
          if (viewKind(v) !== "image") continue;
          const image = o.encodeFrame((await viewBytes(v))!);
          // Its hash and size were the first encoding's.
          delete v.read;
          delete v.size;
          Object.assign(v, { image, sha256: sha256Hex(image) });
        }
      const kind = kinds.get(item.id);
      if (kind !== undefined)
        for (const v of loaded.views) if (viewKind(v) === "audio") owner.set(viewSha256(v), kind);
      return loaded;
    },
  };
  const segmentsByKind = Object.fromEntries(MEDIA_KINDS.map((k) => [k, 0])) as Record<
    MediaKind,
    number
  >;
  let transcribeMs = 0;
  /** The pieces as they come, noting whose recording they are by the first. */
  async function* heard(audio: AudioInput, found: (kind: MediaKind | undefined) => void) {
    let first = true;
    for await (const piece of "samples" in audio ? [audio] : audio) {
      if (first) found(owner.get(sha256Hex(encodeWav(piece))));
      first = false;
      yield piece;
    }
  }
  const { id, revision, paid, leavesMachine } = o.transcriber;
  const transcriber: Transcriber = {
    id,
    revision,
    paid,
    leavesMachine,
    async transcribe(audio, options) {
      let kind: MediaKind | undefined;
      const t0 = performance.now();
      try {
        const pieces = heard(audio, (k) => {
          kind = k;
        });
        const transcript = await o.transcriber.transcribe(pieces, options);
        if (kind !== undefined) segmentsByKind[kind] += transcript.segments.length;
        return transcript;
      } finally {
        transcribeMs += performance.now() - t0;
      }
    },
  };
  const index = await openIndex({
    backend: "local",
    dir: work,
    embedder: o.embedder,
    spaces: o.audio ? [o.audio] : [],
    transcriber,
    fields: FOLDER_FIELDS,
    source,
  });
  try {
    const sync = await syncSource(index, source);
    const files = new Map(o.manifest.clips.map((c) => [c.file, c.id]));
    const rows: QueryRow[] = [];
    for (const q of o.manifest.queries) {
      const { hits } = await index.find({ words: q.words, limit: 10, embedQuery: o.embedQuery });
      o.onRanking?.(hits);
      const byClip = new Map<string, IndexHit>();
      hits.forEach((h) => {
        const clip = files.get(h.id);
        if (clip !== undefined && !byClip.has(clip)) byClip.set(clip, h);
      });
      const order = [...byClip.keys()];
      let found = 0;
      let hit = 0;
      for (const m of q.matches) {
        const h = byClip.get(m.clip);
        if (!h) continue;
        found++;
        const a = h.anchor as { startS?: unknown; endS?: unknown } | undefined;
        if (
          typeof a?.startS === "number" &&
          typeof a.endS === "number" &&
          a.startS < m.endS &&
          a.endS > m.startS
        )
          hit++;
      }
      const first = order.findIndex((c) => q.matches.some((m) => m.clip === c));
      rows.push({
        id: q.id,
        kind: q.kind,
        recall: found / q.matches.length,
        rr: first < 0 ? 0 : 1 / (first + 1),
        momentsHit: hit,
        momentsFound: found,
      });
    }
    const lines: MeasureLine[] = [];
    for (const kind of MEDIA_KINDS) {
      const mine = rows.filter((r) => r.kind === kind);
      const found = mine.reduce((n, r) => n + r.momentsFound, 0);
      const hit = mine.reduce((n, r) => n + r.momentsHit, 0);
      const values: Record<MediaMeasure, [number, number]> = {
        recall10: [mean(mine.map((r) => r.recall)), mine.length],
        mrr: [mean(mine.map((r) => r.rr)), mine.length],
        moment: [found === 0 ? 0 : hit / found, found],
      };
      for (const measure of MEDIA_MEASURES) {
        const id = slotId(kind, measure);
        const bar = o.slots.get(id) ?? null;
        const [value, count] = values[measure];
        const status =
          bar === null ? "no bar set" : mine.length > 0 && passes(bar, value) ? "pass" : "miss";
        lines.push({ id, kind, measure, value, count, bar, status });
      }
    }
    const audioMinutes = sync.transcribedS / 60;
    const transcribeS = transcribeMs / 1000;
    const speech: SpeechMeasures = {
      transcribeS,
      audioMinutes,
      secondsPerAudioMinute: audioMinutes > 0 ? transcribeS / audioMinutes : 0,
      peakRssBytes: process.resourceUsage().maxRSS * 1024,
      soundSegments: segmentsByKind.sound,
      segmentsByKind,
    };
    return { sync, speech, lines, queries: rows };
  } finally {
    (index as { close?: () => void }).close?.();
    await rm(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

const barText = (b: Bar): string => `${b.op} ${b.unit === "ms" ? b.value : b.value.toFixed(2)}`;

export function formatMediaReport(r: MediaReport): string[] {
  const s = r.sync;
  const out = [
    `synced ${s.written} written, ${s.removed} removed; embedded ${s.embeddedImages} images, ${s.embeddedAudio} audio, ${s.embeddedVideo} video, ${s.embeddedTexts} texts; transcribed ${s.transcribedS} s`,
  ];
  const p = r.speech;
  const by = MEDIA_KINDS.filter((k) => k !== "sound")
    .map((k) => `${k} ${p.segmentsByKind[k]}`)
    .join(", ");
  out.push(
    `transcription ${p.transcribeS.toFixed(1)} s for ${p.audioMinutes.toFixed(1)} audio min: ${p.secondsPerAudioMinute.toFixed(2)} s per audio minute`,
    `peak resident memory ${Math.round(p.peakRssBytes / 1048576)} MB`,
    `transcript segments on sound clips: ${p.soundSegments} (${by})`,
  );
  for (const l of r.lines) {
    const what = l.measure === "moment" ? `${l.count} clips found` : `${l.count} queries`;
    const bar = l.bar ? `bar ${barText(l.bar)}  ${l.status}` : l.status;
    out.push(`${l.id.padEnd(22)}${l.value.toFixed(3)} (${what})  ${bar}`);
  }
  return out;
}

export function missedMediaBars(r: MediaReport): MeasureLine[] {
  return r.lines.filter((l) => l.status === "miss");
}
