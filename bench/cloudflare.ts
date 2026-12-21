import { existsSync } from "node:fs";
import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { syncSource } from "../src/contract.ts";
import { hostedEmbedder } from "../src/hosted/embedder.ts";
import { type Bar, passes } from "./bars.ts";
import { benchTree, find, openBench } from "./bench.ts";
import type { ImageSource } from "./fetch.ts";
import { droppedQueries, type Manifest, relevantOf } from "./manifest.ts";
import { mean, precisionAt5 } from "./metrics.ts";

export const cloudflareOptions = {
  cloudflare: { type: "string" },
  "cloudflare-recording": { type: "string" },
} as const;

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
  const embedder = hostedEmbedder({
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
      const key = createHash("sha256").update(model).update(String(init?.body)).digest("hex");
      if (mode === "live") {
        const response = await fetch(url, init);
        if (path && response.ok) {
          const { result } = (await response.clone().json()) as {
            result: { data: number[][] | { embedding: number[] }[] };
          };
          const row = result.data[0];
          if (row) vectors[key] = Array.isArray(row) ? row : row.embedding;
        }
        return response;
      }
      // A constant response exercises indexing and scoring without simulating relevance.
      const vector = synthetic ? [1, ...Array(media ? 767 : 1023).fill(0)] : vectors[key];
      if (!vector) throw new Error(`Missing Cloudflare recording for ${model} request ${key}`);
      const data = media ? [{ index: 0, embedding: vector }] : [vector];
      return Response.json({ success: true, result: { data } });
    },
  });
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

export async function cloudflareSearch(
  row: NonNullable<Awaited<ReturnType<typeof cloudflareRow>>>,
  manifest: Manifest,
  source: ImageSource,
  bars: Map<string, Bar>,
) {
  const bar = bars.get("words-shipped-p5");
  if (!bar) throw new Error("Missing words-shipped-p5 bar");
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
    const indexed = row.requests;
    const dropped = new Set(droppedQueries(manifest).map((q) => q.id));
    const scores = [];
    for (const q of manifest.writtenQueries) {
      if (dropped.has(q.id)) continue;
      scores.push(
        precisionAt5(
          await find(tree, { words: q.text, limit: 5, embedQuery: true }),
          relevantOf(q),
        ),
      );
    }
    const measured = mean(scores);
    await row.save();
    return {
      embedder: row.label,
      bar: bar.id,
      measured,
      queryRequests: row.requests - indexed,
      n: scores.length,
      target: `${bar.op} ${bar.value}`,
      pass: passes(bar, measured),
    };
  } finally {
    await bench.close();
  }
}
