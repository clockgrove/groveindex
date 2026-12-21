import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { syncSource } from "../../src/contract.ts";
import type { Embedder } from "../../src/embedder.ts";
import { rerank, type Reranker } from "../../src/rerank.ts";
import { folderSource } from "../../src/folder.ts";
import { closeIndex, openSurfaceIndex } from "../../src/surface.ts";
import { type Hit, type Query, regressions, type Report, score } from "./metrics.ts";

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

export { rerank };

export async function run(
  root: string,
  folder: string,
  prepared: Awaited<ReturnType<typeof prepare>>,
  options: {
    embedder?: Embedder | "scripted";
    spaces?: Embedder[];
    reranker?: Reranker;
    onRanking?: (hits: Hit[]) => void;
  } = {},
) {
  const { documents, queries, bytes } = prepared;
  const index = await openSurfaceIndex({
    folder,
    index: join(root, "index"),
    embedder: options.embedder,
    spaces: options.spaces,
    // The comparison shares one CLAP instance across candidates. Avoid loading it twice.
    ...(options.spaces && { models: join(root, "isolated-models") }),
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
    const reordered: Hit[][] = [];
    let queryMs = 0;
    let rerankMs = 0;
    async function measure(mode: "hybrid" | "keyword" | "vector") {
      const rankings: Hit[][] = [];
      const signals = new Set<string>();
      for (const { query } of queries) {
        const before = performance.now();
        const { hits } = await index.find({ words: query, limit: documents.length, mode });
        if (mode === "hybrid") {
          if (options.reranker) queryMs += performance.now() - before;
          options.onRanking?.(hits);
          if (options.reranker) {
            const start = performance.now();
            const ranked = await rerank(query, hits, options.reranker);
            reordered.push(ranked);
            options.onRanking?.(ranked);
            rerankMs += performance.now() - start;
          }
        }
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
    return {
      quality: byMode.hybrid.quality,
      byMode,
      ...(options.reranker && {
        meanQueryMs: queryMs / queries.length,
        rerankedQuality: score(queries, reordered, documents),
        meanAddedMs: rerankMs / queries.length,
      }),
      indexMsPerMB,
      peakRssMB: (process.resourceUsage().maxRSS * 1024) / 1_000_000,
    };
  } finally {
    await closeIndex(index);
  }
}

if (import.meta.main) {
  const { values } = parseArgs({
    options: {
      fixture: { type: "boolean", default: false },
      measure: { type: "boolean", default: false },
    },
  });
  const root = await mkdtemp(join(tmpdir(), "groveindex-documents-"));
  try {
    const folder = join(root, "documents");
    const report = await run(
      root,
      folder,
      await prepare(folder, values.fixture),
      values.fixture ? { embedder: "scripted" } : {},
    );
    console.log(JSON.stringify(report, null, 2));
    if (!values.fixture && !values.measure) {
      const failures = regressions(report.quality, await json<Report>("bars.json"));
      if (failures.length) throw new Error(failures.join("\n"));
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}
