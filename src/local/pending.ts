/** What a sync would do, and its price. */
import { checkDeadline, type ReadOptions } from "../deadline.ts";
import type { PendingResult, Price, SyncRequest } from "../contract/sync.ts";
import { type Embedder, hostedOf } from "../embedder.ts";
import { pricesFor, priceOf, type Units } from "../hosted/prices.ts";
import {
  type Changes,
  type Measure,
  pendingWork,
  type PendingWork,
  type SpaceWork,
} from "../indexer.ts";
import type { Source } from "../source.ts";
import type { IndexState } from "./state.ts";
import { documents, originOf, pushed, checkListing } from "./sent.ts";

export async function readPending(
  index: IndexState,
  req: SyncRequest & ReadOptions,
): Promise<PendingResult> {
  const docs = documents(req);
  const origin = originOf(req);
  if (!req.rebuild) await index.engine.assertSameEmbedder();
  checkDeadline();
  const { changes, needed } = await checkListing(index, req, docs, origin);
  checkDeadline();
  if (needed.length > 0) {
    return {
      needed,
      images: 0,
      texts: 0,
      audio: 0,
      video: 0,
      spaces: index.spaces.map((e) => ({
        space: e.id,
        images: 0,
        texts: 0,
        audio: 0,
        video: 0,
      })),
      price: { usd: 0 },
      audioWindows: 0,
      needsTranscriber: false,
      transcribeS: 0,
      fingerprint: "",
    };
  }
  checkDeadline();
  const work = await pendingOf(index, pushed(req, docs, false), changes, req.rebuild);
  return { needed: [], ...work, ...priced(index, work) };
}

export function pendingOf(
  index: IndexState,
  source: Source,
  changes: Changes,
  rebuild?: boolean,
): Promise<PendingWork> {
  return pendingWork({
    store: index.store,
    embedders: index.spaces,
    ...index.listening(),
    source,
    changes,
    fields: index.o.fields,
    tree: index.collection,
    ...(rebuild !== undefined && { rebuild }),
    measure,
  });
}

/** How to measure the work of a hosted embedder. */
export function measure(e: Embedder): Measure | undefined {
  if (!hostedOf(e)) return undefined;
  const count = (e as { countTokens?: (text: string) => number }).countTokens;
  return count ? { tokens: count } : {};
}

export function priced(
  index: Pick<IndexState, "spaces">,
  work: { spaces: (SpaceWork & { canary?: boolean })[] },
): Pick<PendingResult, "spaces" | "price"> {
  const spaces: PendingResult["spaces"] = work.spaces.map(({ measured, canary, ...w }) => {
    const e = index.spaces.find((x) => x.id === w.space);
    const hosted = e && hostedOf(e);
    if (!hosted) return w;
    // Each measure is absent when uncounted (no tokenizer, an unreadable image header, media
    // without a time anchor), and priceOf then reports "unknown", never an estimate.
    const units: Units = {
      texts: w.texts,
      images: w.images,
      audio: w.audio,
      video: w.video,
      ...measured,
    };
    // Reindex reports document texts only. A check sentence alone still incurs a charge.
    const price = priceOf(
      canary ? { ...units, texts: units.texts + 1 } : units,
      pricesFor(hosted.route, hosted.vendor, hosted.model),
    );
    return { ...w, units, price };
  });
  const price: Price = spaces.some((s) => s.price === "unknown")
    ? "unknown"
    : { usd: spaces.reduce((n, s) => n + (typeof s.price === "object" ? s.price.usd : 0), 0) };
  return { spaces, price };
}
