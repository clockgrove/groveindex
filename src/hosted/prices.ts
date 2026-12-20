import type { EmbedderInput } from "../embedder.ts";
import table from "./prices.json" with { type: "json" };
import type { RouteName } from "./route.ts";

export type PriceUnit =
  | "1M tokens"
  | "image"
  | "1M pixels"
  | "audio second"
  | "audio minute"
  | "video second"
  | "video minute";

/** One published price: what `input` costs on `route` for `model`, and the page that says so. */
export interface PriceRow {
  route: RouteName;
  vendor: string;
  model: string;
  input: EmbedderInput;
  unit: PriceUnit;
  /** US dollars per `unit`, or `"unknown"` when the vendor's page does not state it. */
  usd: number | "unknown";
  source: string;
}

export const PRICES: readonly PriceRow[] = table as PriceRow[];

export function pricesFor(route: RouteName, vendor: string, model: string): PriceRow[] {
  return PRICES.filter((r) => r.route === route && r.vendor === vendor && r.model === model);
}

/** The work of one request, as counted by the caller. */
export interface Units {
  texts: number;
  /** Tokens of all the texts; absent when not counted. */
  tokens?: number;
  images: number;
  /** Pixels of all the images; absent when not measured. */
  pixels?: number;
  /** Audio clips. */
  audio: number;
  /** Seconds of all the audio clips; absent when not measured. */
  audioSeconds?: number;
  /** Video clips. */
  video: number;
  /** Seconds of all the video clips; absent when not measured. */
  videoSeconds?: number;
}

/** The price of the work, or `"unknown"` when any counted work has no stated price or cannot be measured. Never an estimate. */
export function priceOf(units: Units, rows: readonly PriceRow[]): { usd: number } | "unknown" {
  const row = (input: EmbedderInput) => rows.find((r) => r.input === input);
  let usd = 0;
  const add = (input: EmbedderInput, measure: (unit: PriceUnit) => number | undefined) => {
    const r = row(input);
    if (!r || r.usd === "unknown") return false;
    const n = measure(r.unit);
    if (n === undefined) return false;
    usd += n * r.usd;
    return true;
  };
  const per = (n: number, unit: PriceUnit, a: PriceUnit, b: PriceUnit, bPerA: number) =>
    unit === a ? n : unit === b ? n / bPerA : undefined;
  if (units.texts > 0) {
    const tokens = units.tokens;
    if (!add("text", (u) => (u === "1M tokens" && tokens !== undefined ? tokens / 1e6 : undefined)))
      return "unknown";
  }
  if (units.images > 0) {
    const pixels = units.pixels;
    const measure = (u: PriceUnit) =>
      u === "image"
        ? units.images
        : u === "1M pixels" && pixels !== undefined
          ? pixels / 1e6
          : undefined;
    if (!add("image", measure)) return "unknown";
  }
  if (units.audio > 0 || (units.audioSeconds ?? 0) > 0) {
    const s = units.audioSeconds;
    if (s === undefined) return "unknown";
    if (!add("audio", (u) => per(s, u, "audio second", "audio minute", 60))) return "unknown";
  }
  if (units.video > 0 || (units.videoSeconds ?? 0) > 0) {
    const s = units.videoSeconds;
    if (s === undefined) return "unknown";
    if (!add("video", (u) => per(s, u, "video second", "video minute", 60))) return "unknown";
  }
  return { usd };
}
