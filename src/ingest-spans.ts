import { WINDOW_S } from "./media.ts";
import { GroveIndexError } from "./errors.ts";
import type { IngestInput } from "./ingest-ledger.ts";
import { type LoadedDocument, type LoadedView, sha256Hex } from "./source.ts";

const WIDTH = 6 * WINDOW_S;
const STRIDE = WIDTH - WINDOW_S;
const PAGES = 10;
// Limit amplification even if a converter reports many overlapping, long-lived frames.
const MAX_EXTRA_VIEWS = 65_536;

type Versions = Pick<IngestInput, "format" | "embedder">;
type Span =
  | { kind: "time"; startS: number; endS: number }
  | { kind: "pages"; first: number; last: number }
  | { kind: "whole" };

export interface IngestSpan extends Versions {
  sha256: string;
  span: Span;
  key: string;
  views: LoadedView[];
}

function append(groups: Map<number, LoadedView[]>, start: number, view: LoadedView) {
  const group = groups.get(start);
  if (group) group.push(view);
  else groups.set(start, [view]);
}

/** Group converted views before embedding. Overlap preserves view names for deduplication at fold. */
export function ingestSpans(doc: LoadedDocument, { format, embedder }: Versions): IngestSpan[] {
  if (!format.trim() || !embedder.trim()) {
    throw new GroveIndexError("invalid_input", "Ingest requires format and embedder versions.");
  }
  const times = new Map<number, LoadedView[]>();
  const pages = new Map<number, LoadedView[]>();
  const whole: LoadedView[] = [];
  let duration = 0;
  let latestStart = 0;
  let lastPage = 0;
  let extra = 0;
  for (const view of doc.views) {
    const a = view.anchor;
    if (a && "startS" in a) {
      const { startS, endS } = a;
      if (
        !(
          Number.isFinite(startS) &&
          Number.isFinite(endS) &&
          startS >= 0 &&
          endS >= startS &&
          endS <= Number.MAX_SAFE_INTEGER - WIDTH
        )
      ) {
        throw new GroveIndexError("invalid_input", "Invalid ingest time range.");
      }
      duration = Math.max(duration, endS);
      latestStart = Math.max(latestStart, startS);
      // Half-open intervals. A final frame with unknown duration is a point.
      const first = Math.max(0, Math.floor((startS - WINDOW_S) / STRIDE));
      const last =
        startS === endS
          ? Math.floor(startS / STRIDE)
          : Math.max(first, Math.ceil(endS / STRIDE) - 1);
      extra += last - first;
      if (extra > MAX_EXTRA_VIEWS) {
        throw new GroveIndexError("invalid_input", "Too many overlapping ingest windows.");
      }
      for (let i = first; i <= last; i++) append(times, i * STRIDE, view);
    } else if (a && "page" in a && !a.attachment) {
      if (!Number.isSafeInteger(a.page) || a.page < 1 || a.page > Number.MAX_SAFE_INTEGER - PAGES) {
        throw new GroveIndexError("invalid_input", "Invalid ingest page.");
      }
      lastPage = Math.max(lastPage, a.page);
      append(pages, Math.floor((a.page - 1) / PAGES) * PAGES + 1, view);
    } else {
      whole.push(view);
    }
  }

  // A converted document's own sha256 can include converter settings.
  const sha256 = sha256Hex(doc.bytes);
  const results: IngestSpan[] = [];
  function emit(span: Span, views: LoadedView[]) {
    results.push({ sha256, span, key: JSON.stringify([sha256, span]), format, embedder, views });
  }
  for (const [startS, views] of [...times].sort(([a], [b]) => a - b)) {
    // Omit a final window entirely covered by its predecessor, unless it adds a boundary frame.
    if (startS > 0 && duration <= startS + WINDOW_S && latestStart < startS + WINDOW_S) continue;
    emit({ kind: "time", startS, endS: Math.min(startS + WIDTH, duration) }, views);
  }
  for (const [first, views] of [...pages].sort(([a], [b]) => a - b)) {
    emit({ kind: "pages", first, last: Math.min(first + PAGES - 1, lastPage) }, views);
  }
  if (whole.length || !results.length) emit({ kind: "whole" }, whole);
  return results;
}
