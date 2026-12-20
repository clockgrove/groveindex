/** The media bench: sync a folder of clips through the index contract, then measure words queries. */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type IndexHit, syncSource, type SyncResult } from "../../src/contract.ts";
import type { Embedder } from "../../src/embedder.ts";
import { FOLDER_FIELDS, folderSource } from "../../src/folder.ts";
import { openIndex } from "../../src/open-index.ts";
import type { Transcriber } from "../../src/transcriber.ts";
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

export interface MediaReport {
  sync: SyncResult;
  lines: MeasureLine[];
  queries: QueryRow[];
}

export interface MediaBenchOptions {
  manifest: MediaManifest;
  dir: string;
  embedder: Embedder;
  audio: Embedder;
  transcriber: Transcriber;
  ffmpeg?: string;
  env?: NodeJS.ProcessEnv;
  sceneThreshold?: number;
  slots: Map<string, Bar | null>;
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
  const source = folderSource(o.dir, {
    ...(o.ffmpeg !== undefined && { ffmpeg: o.ffmpeg }),
    ...(o.env !== undefined && { env: o.env }),
    ...(o.sceneThreshold !== undefined && { sceneThreshold: o.sceneThreshold }),
  });
  const index = await openIndex({
    backend: "local",
    dir: work,
    embedder: o.embedder,
    spaces: [o.audio],
    transcriber: o.transcriber,
    fields: FOLDER_FIELDS,
    source,
  });
  try {
    const sync = await syncSource(index, source);
    const files = new Map(o.manifest.clips.map((c) => [c.file, c.id]));
    const rows: QueryRow[] = [];
    for (const q of o.manifest.queries) {
      const { hits } = await index.find({ words: q.words, limit: 10 });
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
    return { sync, lines, queries: rows };
  } finally {
    (index as { close?: () => void }).close?.();
    await rm(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

const barText = (b: Bar): string => `${b.op} ${b.unit === "ms" ? b.value : b.value.toFixed(2)}`;

export function formatMediaReport(r: MediaReport): string[] {
  const s = r.sync;
  const out = [
    `synced ${s.written} written, ${s.removed} removed; embedded ${s.embeddedImages} images, ${s.embeddedAudio} audio, ${s.embeddedVideo} video, ${s.embeddedTexts} texts; transcribed ${s.transcribedSeconds} s`,
  ];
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
