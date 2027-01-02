/** A search. */
import { TEXT_MANIFEST } from "../model-manifest.ts";
import { layoutOnly, missingMedia, textImage } from "../text-image.ts";
import { markdownToText } from "@clockgrove/groveconvert";
import { perValue } from "../per-value.ts";
import { LanceStore } from "../lance-store.ts";
import { checkDeadline } from "../deadline.ts";
import {
  CONTEXT_PASSAGES,
  contextOf,
  passage,
  searchPage,
  textRows,
  wholeText,
} from "../search-page.ts";
import type {
  FindQuery,
  FindResult,
  IndexHit,
  Passage,
  Signal,
  SpaceLeftOut,
} from "../contract/find.ts";
import { rerank, RERANK_LIMIT } from "../rerank.ts";
import { type Embedder, hostedOf, paidWords } from "../embedder.ts";
import { GroveIndexError } from "../errors.ts";
import {
  bestViewPerDocument,
  deepRankedLists,
  documentOf,
  fuseInputs,
  fullTextAt,
  hitRows,
  readRows,
  poolFor,
  type QueryVectors,
  rankAcross,
  leading,
  RRF_K,
  firstRead,
  kindsRanked,
  NOTHING_HELD,
  MAX_POOL,
  bestWithin,
  rowsWithin,
  rankingsFor,
} from "../find.ts";
import { spacesNeedingTerms } from "../indexer.ts";
import { embedWords } from "../query-words.ts";
import { staged } from "../telemetry.ts";
import { modalityOf } from "../portable.ts";
import { DEFAULT_ORIGIN } from "../source.ts";
import type { Hit } from "../store.ts";
import type { IndexState } from "./state.ts";
import { fromElsewhere, isFresh } from "./freshness.ts";
import { filterTerms, storeTerms } from "./terms.ts";
import { recordTerms, exampleVectors } from "./examples.ts";

export async function readFind(index: IndexState, q: FindQuery): Promise<FindResult> {
  const fields = index.o.fields;
  const examples = q.like === undefined ? [] : [q.like].flat();
  if (textImage() && examples.some((ex) => "image" in ex || "audio" in ex)) throw missingMedia();
  const allowance = perValue(q.perValue, fields);
  // During a merge each index validates the field, but only the final order consumes places.
  const keep = q.merge ? undefined : allowance;
  const trial = index.o.reranker ? undefined : index.o.mcpReranker?.page(q.cursor);
  const page = searchPage(trial ? { ...q, cursor: trial.cursor } : q);
  const { limit, mode } = page;
  await index.engine.assertSameEmbedder({ sameTablesOnly: true });
  checkDeadline();
  // A source is refreshed from before the search; comparing a folder can run beside it.
  const freshness = staged("freshness", () => isFresh(index));
  freshness.catch(() => {});
  if (index.o.source !== undefined) await freshness;
  checkDeadline();
  const terms = await filterTerms(index, q);
  checkDeadline();
  const builtFrom = (await index.store.builtFrom(index.collection)) ?? null;

  checkDeadline();
  const words = q.words?.trim() ?? "";
  const vectors: QueryVectors = {};
  const left = new Map<string, SpaceLeftOut>();
  if (words !== "" && mode !== "keyword") {
    const paid = index.spaces.filter(paidWords);
    const asked =
      q.embedQuery === true || (q.embedQuery === undefined && index.o.embedWords !== false);
    const reason = q.embedQuery === false ? "query" : "setting";
    let skipped: Embedder[] = asked ? [] : paid;
    let skipReason: SpaceLeftOut["reason"] = reason;
    let free = index.spaces.filter((e) => !paidWords(e) || asked);
    if (asked && q.embedQuery !== true && index.o.readOnly === true) {
      const blocked = await spacesNeedingTerms(index.store, free.filter(paidWords));
      if (blocked.length > 0) {
        skipped = blocked;
        skipReason = "read_only";
        free = free.filter((e) => !blocked.includes(e));
      }
    }
    for (const e of skipped)
      left.set(`${e.id}\0words`, { space: e.id, input: "words", reason: skipReason });
    await recordTerms(index, free.filter(paidWords));
    checkDeadline();
    const embedded = await staged("embed", async () => {
      const encode = async (e: Embedder) =>
        layoutOnly(e) || (await index.store.mayHold?.(kindsRanked(e, index.spaces), e.id)) === false
          ? [NOTHING_HELD]
          : embedWords(e, words);
      // Building both large tokenizers together raises peak memory. Keep the CLI's
      // text-first loading order without moving its ranking in the result.
      const first = index.o.oneShot && free.find((e) => e.id === TEXT_MANIFEST.id);
      if (!first) return Promise.all(free.map(encode));
      const text = await encode(first);
      return Promise.all(free.map((e) => (e === first ? text : encode(e))));
    });
    if (free.length > 0) {
      vectors.words = Object.fromEntries(free.map((e, i) => [e.id, embedded[i]?.[0]])) as Record<
        string,
        Float32Array
      >;
    }
  }
  checkDeadline();
  if (examples.length > 0) {
    // Result filters may exclude the example itself. Only access terms restrict its lookup.
    const access = await storeTerms(index, { filter: q.filter?.filter((term) => term.access) });
    vectors.examples = (
      await staged("embed", () =>
        Promise.all(
          examples.map((ex, i) =>
            exampleVectors(
              index,
              ex,
              q.merge?.examples[i] ?? i,
              q.embedQuery === true,
              access,
              left,
            ),
          ),
        ),
      )
    ).flat();
  }

  checkDeadline();
  const candidateLimit = Math.min(q.merge?.limit ?? limit, limit);
  const automatic = trial?.model;
  const chosen = index.o.reranker ?? automatic;
  // It reorders the leading documents, so a page past them stays as it is.
  // With overlapping lists a different order can change even the number retained in the window.
  // A sidecar can supply a list even for a scalar declaration.
  const replay = q.perValue !== undefined;
  const reorders = replay || page.offset < (chosen?.documents ?? RERANK_LIMIT);
  // A keyword search sends nothing to any service.
  const allowed = chosen?.hosted ? mode !== "keyword" : !index.spaces.some(hostedOf);
  const classify =
    words && !examples.length && !q.merge && reorders && allowed ? chosen : undefined;
  const depth = (limit: number) =>
    q.perValue ? Math.min(MAX_POOL, poolFor(limit)) : poolFor(limit);
  const pool = depth(candidateLimit);
  const perDocument = classify?.passages ?? 1;
  const reads = classify?.documents ?? RERANK_LIMIT;
  const rankings = rankingsFor(
    index.spaces,
    mode === "vector" ? "" : words,
    vectors,
    Math.max(pool, depth(perDocument > 1 ? reads * perDocument : 0)),
  );
  const ledger = index.store instanceof LanceStore ? await index.store.ledger() : undefined;
  const pendingVectors = ledger?.pendingVectors(index.collection);
  const asked = [{ store: index.store, tree: index.collection, filter: terms }];
  let ranked: Hit[];
  let lists: Hit[][] = [];
  let total: number | undefined;
  let deeper = false;
  let extend: (() => Promise<Hit[]>) | undefined;
  let leadingLists: Hit[][] = [];
  const signals = new Map<string, Signal[]>();
  if (rankings.length === 0 && mode === "vector") {
    ranked = [];
  } else if (rankings.length === 0 && keep) {
    // Filter-only searches have no ranking depth. Resolve the ordered names in batches below.
    const names = await leading(asked[0]!, fields);
    ranked = [...names.values()]
      .sort((a, b) => (a.key < b.key ? -1 : 1))
      .map((row) => ({ row: row as Hit["row"], score: 0 }));
  } else if (rankings.length === 0) {
    // Keep one extra document for nextCursor. Merges also need the full distinct count.
    const documentIds = q.merge ? new Set<string>() : undefined;
    const rows = await rankAcross(
      asked,
      { limit: page.offset + limit + 1, documentIds },
      {},
      fields,
      index.spaces,
    );
    if (documentIds) total = (q.minScore ?? 0) > 0 ? 0 : documentIds.size;
    ranked = bestViewPerDocument(rows).map((h) => ({ row: h.row, score: 0 }));
  } else {
    // The first pool's order stands as it always was. Documents only deeper reads find follow
    // it, each level appending after the shallower ones, so a page's order does not depend
    // on how deep it reads. A reranker reorders the leading `reads` documents, so with one
    // every page builds the order at least that far and reranks the same window.
    const step = candidateLimit + 1;
    // A search merged over indexes first takes what the first pool holds, and reads on only when
    // it asks for more than that.
    const wanted = limit > pool ? limit : candidateLimit;
    const needed = Math.max(page.offset + wanted + 1, classify ? reads : 0);
    const canonical: Hit[] = [];
    const seen = new Set<string>();
    const read = await firstRead(
      asked,
      rankings,
      mode === "vector" ? "" : words,
      fields,
      pool,
      index.spaces,
    );
    const keyword = fullTextAt(rankings);
    let wordsOnly: Set<string> | undefined;
    if (ledger && pendingVectors && keyword > 0) {
      // Collect the keyword candidates for every depth this page can need before the
      // single ledger lookup. Keep the original depths for stable page boundaries.
      const { lists, fetched } = read.from;
      const candidates = await deepRankedLists(
        asked,
        [rankings[keyword]!],
        fields,
        { pool, documents: keep ? MAX_POOL : needed },
        { lists: [lists[keyword]!], depths: [pool], fetched: [fetched[keyword]!] },
      );
      lists[keyword] = candidates.lists[0]!;
      fetched[keyword] = candidates.fetched[0]!;
      const ids = [...new Set(candidates.leading[0]!.map((h) => h.row.id))];
      if (ids.length) wordsOnly = ledger.pendingVectorIds(index.collection, ids);
    }
    const whole = {
      wordsOnly,
      levels: read.levels,
      tops: read.tops,
      spaces: index.spaces,
      pictureOdds: index.o.pictureOdds,
    };
    // Documents that only a ranking without a share found follow all that the others find.
    const mix = { ...whole, shared: true };
    let deep = await deepRankedLists(asked, rankings, fields, { pool, documents: 0 }, read.from);
    for (const hit of bestViewPerDocument(fuseInputs(deep.leading, rankings, RRF_K, mix))) {
      seen.add(documentOf(hit));
      canonical.push(hit);
    }
    let target = step;
    // Resume the same ranking after reranking if too few values survived.
    let exhausted = false;
    const grow = async (needed: number) => {
      for (; canonical.length < needed && !deep.done; target *= 2) {
        deep = await deepRankedLists(asked, rankings, fields, { pool, documents: target }, deep);
        for (const hit of bestViewPerDocument(fuseInputs(deep.leading, rankings, RRF_K, mix))) {
          const doc = documentOf(hit);
          if (seen.has(doc)) continue;
          if (canonical.length >= target && (keep || canonical.length < needed) && !deep.done)
            break;
          seen.add(doc);
          canonical.push(hit);
        }
      }
      if (canonical.length < needed) {
        exhausted = true;
        for (const hit of bestViewPerDocument(fuseInputs(deep.leading, rankings, RRF_K, whole))) {
          if (seen.has(documentOf(hit))) continue;
          seen.add(documentOf(hit));
          canonical.push(hit);
        }
      }
      leadingLists = deep.leading;
    };
    await grow(needed);
    if (keep)
      extend = async () => {
        if (exhausted) return [];
        const start = canonical.length;
        await grow(start + 1);
        return canonical.slice(start);
      };
    lists = deep.lists;
    deeper = q.merge !== undefined && !deep.done;
    ranked = canonical;
  }
  checkDeadline();
  const documents = bestViewPerDocument(ranked);
  // Rerank the same leading window before slicing any page.
  const resolved = new Map<Hit, Hit["row"]>();
  let suffix = "";
  let reranked: FindResult["reranked"];
  if (classify) {
    const groups = await staged("rows", async () => {
      const ranked = documents.slice(0, reads);
      const others = ranked.map((hit) => {
        const own = lists.map((list) => list.filter((h) => documentOf(h) === documentOf(hit)));
        return bestWithin(own, perDocument)
          .map((h) => h.row)
          .filter((row) => row.key !== hit.row.key);
      });
      const [rows, passages] = await Promise.all([
        hitRows(
          asked,
          ranked.map((hit) => hit.row),
          fields,
          { searchText: classify.headings },
        ),
        readRows(asked, others.flat(), fields, { searchText: classify.headings }),
      ]);
      const byKey = new Map(passages.flatMap((row) => (row ? [[row.key, row]] : [])));
      const read = ranked.flatMap((hit, i) => {
        const row = rows[i];
        const more = others[i]!.flatMap((name) => byKey.get(name.key) ?? []);
        return row ? [{ hit, row, more }] : [];
      });
      // A document that is gone since it was ranked gives its place to the next.
      documents.splice(0, ranked.length, ...read.map(({ hit }) => hit));
      return read.map(({ hit, row, more }) => {
        resolved.set(hit, row);
        // A picture or sound has only its file name as text, which says nothing of what it holds.
        return [row, ...more]
          .filter((r) => modalityOf(r.viewKind) === "text")
          .slice(0, perDocument)
          .map((passage) => {
            const own = passage === row ? hit : { ...hit, row: passage };
            resolved.set(own, passage);
            const text = classify.headings
              ? markdownToText(passage.searchText ?? passage.text ?? "")
              : passage.text;
            return { hit: own, text };
          });
      });
    });
    checkDeadline();
    // Documents without a passage to read keep their places; the others fill the rest.
    const places = groups.flatMap((group, i) => (group.length > 0 ? [i] : []));
    // No service is paid for one passage alone, which has nothing to change places with.
    const paidAlone = classify.hosted !== undefined && groups.flat().length === 1;
    if (places.length > 0 && (replay || places.at(-1)! >= page.offset) && !paidAlone) {
      try {
        const read = places.map((i) => groups[i]!);
        const reordered = await staged("rerank", () => rerank(words, read, classify));
        suffix = trial?.suffix?.() ?? "";
        reordered.forEach(({ hit }, i) => {
          documents[places[i]!] = hit;
        });
        if (classify.hosted) reranked = { by: classify.hosted.id };
      } catch (err) {
        // A service that is down must not take search with it: the fused order stands.
        if (!classify.hosted && classify !== automatic) throw err;
        if (classify.hosted)
          reranked = {
            by: classify.hosted.id,
            error: err instanceof GroveIndexError ? err.code : "rerank_failed",
          };
      }
      checkDeadline();
    }
  }
  let eligible = documents;
  if (keep) {
    eligible = [];
    const end = page.offset + limit;
    let candidates = documents;
    while (candidates.length && eligible.length <= end) {
      for (let at = 0; at < candidates.length && eligible.length <= end; at += 100) {
        checkDeadline();
        const batch = candidates
          .slice(at, at + 100)
          .filter((hit) => hit.score >= (q.minScore ?? -Infinity));
        const rows = await readRows(
          asked,
          batch.map((hit) => resolved.get(hit) ?? hit.row),
          fields,
        );
        for (const [i, hit] of batch.entries()) {
          const row = rows[i];
          if (row && keep({ ...row.fields, ...row.sidecar })) {
            eligible.push({ ...hit, row });
            if (eligible.length > end) break;
          }
        }
      }
      if (!extend || eligible.length > end) break;
      candidates = await extend();
    }
  }
  leadingLists.forEach((list, li) => {
    const name = rankings[li] as (typeof rankings)[number];
    bestViewPerDocument(list).forEach((h, i) => {
      const doc = documentOf(h);
      const signal: Signal = { signal: name.signal, rank: i + 1, score: h.score };
      if (name.space !== undefined && name.signal !== "words-fulltext") signal.space = name.space;
      if (name.example !== undefined) signal.example = name.example;
      signals.set(doc, [...(signals.get(doc) ?? []), signal]);
    });
  });

  const { hits: top, ...continuation } = page.slice(eligible);
  const overlaps = index.passageModel !== undefined;
  // The whole text of a hit is wider than its view, but never than what the caller may read.
  const readable = terms.filter((term) => term.access || term.field !== "view");
  checkDeadline();
  const hits = await staged("rows", async () => {
    const unread = top.filter((hit) => !resolved.has(hit));
    const rows = await hitRows(
      asked,
      unread.map((hit) => hit.row),
      fields,
    );
    unread.forEach((hit, i) => {
      if (rows[i]) resolved.set(hit, rows[i]);
    });
    const there = top.filter((hit) => resolved.has(hit));
    return Promise.all(
      there.map(async (candidate, i): Promise<IndexHit> => {
        const { score } = candidate;
        const row = resolved.get(candidate)!;
        checkDeadline();
        const hit: IndexHit = {
          collection: index.collection,
          id: row.id,
          uri: row.uri,
          rank: page.offset + i + 1,
          score,
          view: row.view,
          media: row.viewKind,
          fields: { ...row.fields, ...row.sidecar },
          provenance: row.provenance ?? { origin: DEFAULT_ORIGIN },
          signals: signals.get(documentOf({ row })) ?? [],
        };
        if (row.anchor !== undefined) hit.anchor = row.anchor;
        const text = passage(row, words);
        if (text !== undefined) hit.text = text;
        const wanted = Math.max(q.passages ?? 0, q.context ? CONTEXT_PASSAGES : 0);
        if (wanted > 0) {
          const within = await rowsWithin(asked[0]!, row.id, rankings, fields, wanted + 1);
          const own = within.find((h) => h.row.key === row.key);
          const rest = within.filter((h) => h !== own);
          const matched = [{ row, score: own?.score ?? rest[0]?.score ?? score }, ...rest];
          if (q.passages !== undefined) {
            hit.passages = matched.slice(0, q.passages).map((h): Passage => {
              const { view, viewKind: media, anchor } = h.row;
              const text = passage(h.row, words);
              return {
                view,
                media,
                ...(anchor !== undefined && { anchor }),
                ...(text !== undefined && { text }),
                score: h.score,
              };
            });
          }
          if (q.context) {
            const rows = await textRows(index.store, row, fields, readable);
            const best = matched.slice(0, CONTEXT_PASSAGES).map((h) => h.row);
            const context = contextOf(rows, best, words, q.context, overlaps);
            if (context.length > 0) hit.context = context;
          }
        }
        if (q.include?.includes("documentText")) {
          const documentText = await wholeText(index.store, row, fields, readable, overlaps);
          if (documentText !== undefined) hit.documentText = documentText;
        }
        if (row.metadata !== undefined) hit.metadata = row.metadata;
        return hit;
      }),
    );
  });
  const fresh = await freshness;
  // A build that never finished still holds what a source wrote; `put` alone writes none.
  const fromSource = !fresh && builtFrom === null && (await fromElsewhere(index));
  const nextCursor =
    continuation.nextCursor ?? (deeper ? String(page.offset + top.length) : undefined);
  return {
    ...(nextCursor && { nextCursor: nextCursor + suffix }),
    ...(pendingVectors && { pendingVectors }),
    ...(q.merge && {
      merge: {
        limit: candidateLimit,
        ...(total !== undefined && { total }),
      },
    }),
    hits,
    ...(reranked && { reranked }),
    ...(left.size > 0 && { spacesLeftOut: [...left.values()] }),
    fresh,
    indexes: [
      {
        collection: index.collection,
        backend: "local",
        fresh,
        builtFrom,
        ...(fromSource && { fromSource }),
      },
    ],
  };
}
