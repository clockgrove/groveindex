/** What building an index for other embedders takes: what is missing, the price and the disk. */
import { checkDeadline } from "../deadline.ts";
import type { ReindexPlan, ReindexStatus } from "../contract/reindex.ts";
import type { Embedder } from "../embedder.ts";
import { type Measured, measureOf, type SpaceWork } from "../indexer.ts";
import type { LanceStore } from "../lance-store.ts";
import { neededBytes, unfilled } from "../reindex.ts";
import { measure, priced } from "./pending.ts";

const COUNTS = { text: "texts", image: "images", audio: "audio", video: "video" } as const;
const MEASURES = ["tokens", "pixels", "audioS", "videoS"] as const;
const MISSING_SHOWN = 100;

/** Adds what was measured of a page. A total that lacks a part is absent from then on. */
function plus(total: Measured, page: Measured): Measured {
  return Object.fromEntries(
    MEASURES.flatMap((name) => {
      const [a, b] = [total[name], page[name]];
      return a === undefined || b === undefined ? [] : [[name, a + b]];
    }),
  );
}

/**
 * Counts and prices what the next embedders still have to embed, a page of documents at a time and
 * without a model call. A document that a sync has to send again is not in the price: that sync
 * says its own. Whoever watches a job asks often: then no document is read.
 */
export async function reindexPlan(
  store: LanceStore,
  next: Embedder[],
  status: ReindexStatus,
): Promise<ReindexPlan> {
  const disk = {
    neededBytes: next.length ? await neededBytes(store, next) : 0,
    freeBytes: (await store.disk(false))?.freeBytes ?? 0,
  };
  if (status.job) return { ...status, spaces: [], price: "unknown", disk };
  const spaces = next.map((embedder) => {
    const work: SpaceWork = { space: embedder.id, images: 0, texts: 0, audio: 0, video: 0 };
    const how = measure(embedder);
    if (how) work.measured = { tokens: 0, pixels: 0, audioS: 0, videoS: 0 };
    return { work, how };
  });
  const missing = { documents: 0, ids: [] as string[] };
  // Without next embedders there is nothing to build.
  for await (const page of next.length ? unfilled(store, next) : []) {
    checkDeadline();
    const wanted = page.flatMap((document) => {
      if (!document.missing) return document.wanted;
      missing.documents++;
      if (missing.ids.length < MISSING_SHOWN) missing.ids.push(document.of.path);
      return [];
    });
    for (const { work, how } of spaces) {
      const own = wanted.filter(({ space }) => space === work.space);
      for (const { modality } of own) work[COUNTS[modality]]++;
      if (how) work.measured = plus(work.measured!, measureOf(own, how));
    }
  }
  return {
    ...status,
    // After a switch, what the table before lacks concerns only the way back.
    ...(!status.missing && status.state !== "switched" && missing.documents > 0 && { missing }),
    ...priced({ spaces: next }, { spaces: spaces.map(({ work }) => work) }),
    disk,
  };
}
