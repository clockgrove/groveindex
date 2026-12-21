import { existsSync } from "node:fs";
import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { syncSource } from "../src/contract.ts";
import type { RouteFactory } from "../src/hosted/route.ts";
import { cloudflare } from "../src/hosted/routes/cloudflare.ts";
import { hostedEmbedder } from "../src/index.ts";
import { type Bar, passes } from "./bars.ts";
import { benchTree, find, openBench, precisionScores } from "./bench.ts";
import type { ImageSource } from "./fetch.ts";
import type { Manifest } from "./manifest.ts";
import { POOL_DEPTH } from "./relevance.ts";
import { mean } from "./metrics.ts";

export const cloudflareOptions = {
  cloudflare: { type: "string" },
  "cloudflare-recording": { type: "string" },
} as const;

function recordingKey(model: string, body: RequestInit["body"]) {
  return createHash("sha256").update(model).update(String(body)).digest("hex");
}

function recordingRoute(vectors: Record<string, number[]>): RouteFactory {
  return (ctx) => ({
    async embed(kind, items) {
      // Scope the request hash to this call even when multiple inputs are in flight.
      let key: string | undefined;
      const client = cloudflare({
        ...ctx,
        fetch(url, init) {
          key = recordingKey(ctx.model, init?.body);
          return ctx.fetch(url, init);
        },
      });
      const result = await client.embed(kind, items);
      const [vector] = Array.isArray(result) ? result : result.vectors;
      if (key && vector?.length === ctx.dimension) vectors[key] = vector;
      return result;
    },
  });
}

export async function cloudflareRow(
  family: "search" | "media",
  options: { cloudflare?: string; "cloudflare-recording"?: string; fixture?: boolean },
) {
  const mode = options.cloudflare;
  const path = options["cloudflare-recording"];
  if (mode === undefined && path === undefined) return;
  if (mode !== "live" && mode !== "replay") throw new Error("--cloudflare requires live or replay");
  if (mode === "replay" && !path && !options.fixture)
    throw new Error("Cloudflare replay requires --cloudflare-recording or --fixture");
  if (mode === "live" && path && existsSync(path))
    throw new Error("Cloudflare recording file already exists");
  const media = family === "media";
  const model = media ? "embeddinggemma-2" : "qwen3-embedding-0.6b";
  const vectors: Record<string, number[]> =
    mode === "replay" && path ? JSON.parse(await readFile(path, "utf8")) : {};
  const synthetic = mode === "replay" && !path;
  let requests = 0;
  const embedder = hostedEmbedder(
    {
      onUsage: () => {
        requests++;
      },
      route: "cloudflare",
      vendor: media ? "google" : "qwen",
      model,
      key: { keyEnv: "CLOUDFLARE_API_TOKEN" },
      env:
        mode === "live"
          ? process.env
          : {
              CLOUDFLARE_API_TOKEN: "fixture",
              CLOUDFLARE_ACCOUNT_ID: "0123456789abcdef0123456789abcdef",
              CLOUDFLARE_GATEWAY_ID: "fixture",
            },
      async fetch(url, init) {
        if (mode === "live") return fetch(url, init);
        const key = recordingKey(model, init?.body);
        // A constant response exercises indexing and scoring without simulating relevance.
        const vector = synthetic ? [1, ...Array(media ? 767 : 1023).fill(0)] : vectors[key];
        if (!vector) throw new Error(`Missing Cloudflare recording for ${model} request ${key}`);
        const data = media ? [{ index: 0, embedding: vector }] : [vector];
        return Response.json({ success: true, result: { data } });
      },
    },
    mode === "live" && path ? { factory: recordingRoute(vectors) } : {},
  );
  return {
    embedder,
    get requests() {
      return requests;
    },
    label: `cloudflare/${model} ${synthetic ? "synthetic fixture replay" : mode}`,
    async save() {
      if (mode === "live" && path)
        await writeFile(path, JSON.stringify(vectors), { flag: "wx", mode: 0o600 });
    },
  };
}

type CloudflareRow = NonNullable<Awaited<ReturnType<typeof cloudflareRow>>>;

function rankingName(row: CloudflareRow) {
  return `fused:${row.embedder.id}@${row.embedder.revision}`;
}

export async function cloudflareRanking(
  row: CloudflareRow,
  manifest: Manifest,
  source: ImageSource,
) {
  const bench = await openBench(row.embedder);
  try {
    const tree = await benchTree(bench, {
      name: "cloudflare",
      images: manifest.images,
      labels: manifest.labels,
      source,
      cardText: true,
    });
    await syncSource(tree.index, tree.source);
    const results = new Map<string, string[]>();
    const requests = new Map<string, number>();
    for (const q of manifest.writtenQueries) {
      const before = row.requests;
      results.set(q.id, await find(tree, { words: q.text, limit: POOL_DEPTH, embedQuery: true }));
      requests.set(q.id, row.requests - before);
    }
    await row.save();
    return { name: rankingName(row), results, requests };
  } finally {
    await bench.close();
  }
}

export async function cloudflareSearch(
  row: CloudflareRow,
  manifest: Manifest,
  source: ImageSource,
  bars: Map<string, Bar>,
  pooled?: Awaited<ReturnType<typeof cloudflareRanking>>,
) {
  const bar = bars.get("words-shipped-p5");
  if (!bar) throw new Error("Missing words-shipped-p5 bar");
  const name = rankingName(row);
  for (const q of manifest.writtenQueries) {
    if (!q.pooledBy?.rankings.includes(name)) {
      throw new Error(
        `written query ${q.id} was not pooled with ${name}; run judge-relevance.ts --pool with --cloudflare`,
      );
    }
  }
  const ranking = pooled ?? (await cloudflareRanking(row, manifest, source));
  let queryRequests = 0;
  const scores = await precisionScores(manifest, async (q) => {
    const top = ranking.results.get(q.id)!.slice(0, 5);
    for (const image of top) {
      if (!q.candidates?.includes(image) || !q.judgements?.some((j) => j.image === image))
        throw new Error(
          `written query ${q.id} has unjudged Cloudflare result ${image}; pool and judge again`,
        );
    }
    queryRequests += ranking.requests.get(q.id)!;
    return top;
  });
  const measured = mean(scores);
  return {
    embedder: row.label,
    bar: bar.id,
    measured,
    queryRequests,
    n: scores.length,
    target: `${bar.op} ${bar.value}`,
    pass: passes(bar, measured),
  };
}
