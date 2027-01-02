import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { syncSource } from "../../src/sync-source.ts";
import type { Embedder } from "../../src/embedder.ts";
import { type Reranker, rerankerOf } from "../../src/rerank.ts";
import { localTextEmbedder, type LocalTextOptions } from "../../src/local-endpoint.ts";
import { folderSource } from "../../src/folder.ts";
import { defaultModelsDir } from "../../src/paths.ts";
import { closeIndex, openSurfaceIndex } from "../../src/surface.ts";
import {
  type HostedRerankerName,
  type HostedRerankerUsage,
  hostedReranker,
} from "../../src/hosted/reranker.ts";
import { realSleep, waitMs } from "../../src/hosted/routes/retry.ts";
import { loadReranker } from "../../src/text-model.ts";
import { documentFloor } from "../search/quality-floor.ts";
import { answered, type Hit, type Query, regressions, type Report, score } from "./metrics.ts";

interface Document {
  id: string;
  format: string;
  url: string;
  sha256: string;
  title: string;
  author: string;
  license: string;
  licenseUrl: string;
}

async function json<T>(name: string): Promise<T> {
  return JSON.parse(await readFile(new URL(name, import.meta.url), "utf8"));
}

export async function corpus() {
  const documents: Document[] = [];
  const queries: Query[] = [];
  for (const group of ["office", "pdf", "web"]) {
    documents.push(...(await json<Document[]>(group + ".json")));
    queries.push(...(await json<Query[]>(group + "-queries.json")));
  }
  // Names, codes, rare words and phrases, each answered by the document that holds them.
  queries.push(...(await json<Query[]>("keyword-queries.json")));
  for (const doc of documents) {
    if (
      !/^[\w-]+(?:\.[\w-]+)+$/.test(doc.id) ||
      !doc.url.startsWith("https://raw.githubusercontent.com/")
    ) {
      throw new Error(`Invalid document source: ${doc.id}`);
    }
  }
  return { documents, queries };
}

async function download(doc: Document) {
  const response = await fetch(doc.url, {
    signal: AbortSignal.timeout(120_000),
    redirect: "error",
  });
  if (!response.ok || !response.body) throw new Error(`${doc.id}: HTTP ${response.status}`);
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > 64 * 1024 * 1024) throw new Error(`${doc.id} exceeds 64 MiB`);
    chunks.push(chunk);
  }
  const data = Buffer.concat(chunks);
  if (createHash("sha256").update(data).digest("hex") !== doc.sha256)
    throw new Error(`${doc.id}: sha256 mismatch`);
  return data;
}

/** The limits on a hit's context to compare; with 0 a hit returns its passage. */
const CONTEXTS = [0, 2000, 4000, 8000];

const examples = [
  {
    id: "baking.md",
    section: "Bread",
    text: "Allow the dough to rise overnight.",
    query: "How long should the dough rise?",
  },
  {
    id: "garden.md",
    section: "Watering",
    text: "Irrigate tomatoes at dawn.",
    query: "When do I irrigate tomatoes?",
  },
];

export async function prepare(folder: string, fixture: boolean) {
  await mkdir(folder);
  let bytes = 0;
  if (fixture) {
    const queries: Query[] = [];
    for (const { id, section, text, query } of examples) {
      const body = `# ${section}\n\n${text}\n`;
      await writeFile(join(folder, id), body);
      bytes += Buffer.byteLength(body);
      queries.push({ kind: "literal", query, answers: [{ id, anchor: { section: [section] } }] });
    }
    return { documents: examples.map(({ id }) => ({ id, format: "md" })), queries, bytes };
  }
  const { documents, queries } = await corpus();
  for (const doc of documents) {
    const data = await download(doc);
    await writeFile(join(folder, doc.id), data, { flag: "wx" });
    bytes += data.length;
  }
  return { documents, queries, bytes };
}

export async function run(
  root: string,
  folder: string,
  prepared: Awaited<ReturnType<typeof prepare>>,
  options: {
    embedder?: Embedder | "scripted";
    spaces?: Embedder[];
    textEndpoint?: LocalTextOptions;
    reranker?: Reranker;
    onRanking?: (hits: Hit[]) => void;
    /** Measure only how often the text returned at each limit answers. */
    contexts?: number[];
    /** The milliseconds the reranker has waited for its service's rate limit, which count for no search. */
    waited?: () => number;
  } = {},
) {
  const { documents, queries, bytes } = prepared;
  const { reranker } = options;
  let reranking = false;
  let rerankMs = 0;
  const index = await openSurfaceIndex({
    // The search itself calls it, so what is measured is what a search does. Off, it keeps the order.
    ...(reranker && {
      // Without `hosted`, so that a service that fails stops the run instead of leaving the order.
      rerankWith: rerankerOf(
        async (query: string, texts: string[]) => {
          if (!reranking) return texts.map((_, i) => -i);
          const start = performance.now();
          const scores = await reranker(query, texts);
          rerankMs += performance.now() - start;
          return scores;
        },
        { ...reranker, hosted: undefined },
      ),
    }),
    folder,
    index: join(root, "index"),
    embedder: options.embedder,
    spaces: options.spaces,
    textEndpoint: options.textEndpoint,
    // Explicit encoders must not pick up extra audio rankings from installed models.
    ...((options.spaces || typeof options.embedder === "object") && {
      models: join(root, "isolated-models"),
    }),
  });
  try {
    const converted = new Set<string>();
    const source = folderSource(folder, {
      stateDir: join(root, "state"),
      onConvert: (path) => converted.add(path),
    });
    const start = performance.now();
    await syncSource(index, source);
    const indexMsPerMB = ((performance.now() - start) * 1_000_000) / bytes;
    for (const { id } of documents)
      if (!converted.has(id)) throw new Error(`${id} was not converted`);
    if (options.contexts) {
      reranking = true;
      const results: Record<string, ReturnType<typeof answered>> = {};
      for (const context of options.contexts) {
        const found = [];
        for (const { query } of queries) {
          const { hits } = await index.find({ words: query, limit: 3, context });
          found.push(
            hits.map(({ id, text = "", context }) => ({
              id,
              texts: context?.map((piece) => piece.text) ?? [text],
            })),
          );
        }
        results[context || "passage"] = answered(queries, found);
      }
      return { contexts: results };
    }
    let queryMs = 0;
    async function measure(mode: "hybrid" | "keyword" | "vector") {
      const rankings: Hit[][] = [];
      const signals = new Set<string>();
      for (const { query } of queries) {
        const before = performance.now();
        const { hits } = await index.find({ words: query, limit: documents.length, mode });
        if (mode === "hybrid" && !reranking) queryMs += performance.now() - before;
        options.onRanking?.(hits);
        for (const hit of hits) for (const { signal } of hit.signals) signals.add(signal);
        rankings.push(hits.map(({ id, anchor }) => ({ id, anchor })));
      }
      return { quality: score(queries, rankings, documents), signals: [...signals].sort() };
    }
    const byMode = {
      hybrid: await measure("hybrid"),
      keyword: await measure("keyword"),
      vector: await measure("vector"),
    };
    reranking = true;
    const reranked = reranker && (await measure("hybrid"));
    return {
      ...((options.textEndpoint ||
        (typeof options.embedder === "object" && options.embedder.localEndpoint)) && {
        localEndpoint: (await index.status()).localEndpoint,
      }),
      quality: byMode.hybrid.quality,
      byMode,
      ...(reranked && {
        meanQueryMs: queryMs / queries.length,
        rerankedQuality: reranked.quality,
        meanAddedMs: (rerankMs - (options.waited?.() ?? 0)) / queries.length,
      }),
      indexMsPerMB,
      peakRssMB: (process.resourceUsage().maxRSS * 1024) / 1_000_000,
    };
  } finally {
    await closeIndex(index);
  }
}

/** Every limit reranks the same passages, so each is scored once. */
function remembering(reranker: Reranker): Reranker {
  const scores = new Map<string, Promise<number[]>>();
  return rerankerOf(
    (query: string, texts: string[]) => {
      const key = JSON.stringify([query, texts]);
      const known = scores.get(key) ?? reranker(query, texts);
      scores.set(key, known);
      return known;
    },
    { ...reranker, hosted: undefined },
  );
}

const LIMIT_WAIT_MS = 15_000;

/** A `fetch` that waits while the service answers 429, all requests together, and then asks again. */
function patient() {
  let [waited, pause] = [0, undefined as Promise<void> | undefined];
  const send: typeof fetch = async (input, init) => {
    for (;;) {
      await pause;
      const res = await fetch(input instanceof Request ? input.clone() : input, init);
      if (res.status !== 429) return res;
      await res.body?.cancel();
      const ms = Math.max(1_000, waitMs(res.headers, LIMIT_WAIT_MS));
      pause ??= realSleep(ms).then(() => {
        waited += ms;
        pause = undefined;
      });
    }
  };
  return { fetch: send, waited: () => waited };
}

export function benchOptions() {
  const { values } = parseArgs({
    options: {
      fixture: { type: "boolean", default: false },
      measure: { type: "boolean", default: false },
      context: { type: "boolean", default: false },
      reranker: { type: "string" },
      "allow-retention": { type: "boolean", default: false },
      "text-url": { type: "string" },
      "text-model": { type: "string" },
      "text-dimension": { type: "string" },
      "text-key-env": { type: "string" },
      "allow-public-text": { type: "boolean" },
    },
  });
  const {
    fixture,
    measure,
    context,
    reranker,
    "allow-retention": allowRetention,
    "text-url": baseUrl,
    "text-model": model,
    "text-dimension": dimension,
    "text-key-env": keyEnv,
    "allow-public-text": allowPublic,
  } = values;
  let textEndpoint: LocalTextOptions | undefined;
  if ([baseUrl, model, dimension, keyEnv, allowPublic].some((value) => value !== undefined)) {
    if (!baseUrl || !model) throw new Error("Give both --text-url and --text-model.");
    textEndpoint = {
      baseUrl,
      model,
      keyEnv,
      allowPublic,
      dimension: dimension === undefined ? undefined : Number(dimension),
    };
  }
  return { fixture, measure, context, textEndpoint, reranker, allowRetention };
}

if (import.meta.main) {
  const { fixture, measure, context, textEndpoint, reranker, allowRetention } = benchOptions();
  const usage: HostedRerankerUsage[] = [];
  const service = patient();
  const chosen: Reranker | undefined =
    reranker === undefined
      ? undefined
      : reranker === "bundled"
        ? await loadReranker(defaultModelsDir())
        : hostedReranker(reranker as HostedRerankerName, {
            retention: allowRetention ? "provider-terms" : "zero",
            // Time for the waits too.
            timeoutMs: 900_000,
            fetch: service.fetch,
            onUsage: (request) => usage.push(request),
          });
  const root = await mkdtemp(join(tmpdir(), "groveindex-documents-"));
  try {
    const folder = join(root, "documents");
    const report = await run(root, folder, await prepare(folder, fixture), {
      embedder: fixture
        ? textEndpoint
          ? await localTextEmbedder(textEndpoint)
          : "scripted"
        : undefined,
      textEndpoint: fixture ? undefined : textEndpoint,
      ...(chosen && { reranker: context ? remembering(chosen) : chosen }),
      ...(context && { contexts: CONTEXTS }),
      waited: service.waited,
    });
    const total = (of: "promptTokens" | "usd") =>
      usage.every((request) => request[of] !== undefined)
        ? usage.reduce((sum, request) => sum + (request[of] as number), 0)
        : "unknown";
    console.log(
      JSON.stringify(
        {
          ...report,
          ...(chosen && { reranker }),
          ...(chosen?.hosted && {
            requests: usage.length,
            promptTokens: total("promptTokens"),
            usd: total("usd"),
            waitedMs: service.waited(),
          }),
        },
        null,
        2,
      ),
    );
    if (!fixture && !measure && "quality" in report) {
      const bars = await json<Report>("bars.json");
      // Media bench also runs this standalone gate before comparing the two revisions.
      if (process.env.GITHUB_WORKFLOW === "Media bench" && process.env.SUITE === "documents") {
        bars.overall.mrr = documentFloor(bars.overall.mrr, "mrr");
        for (const group of [bars.byKind, bars.byFormat])
          for (const scores of Object.values(group))
            for (const key of ["recallAt10", "mrr", "anchorAccuracy"] as const)
              scores[key] = documentFloor(scores[key], key, scores.count);
      }
      const failures = regressions(report.quality, bars);
      if (failures.length) throw new Error(failures.join("\n"));
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}
