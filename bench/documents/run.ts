import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { syncSource } from "../../src/contract.ts";
import { FOLDER_FIELDS, folderSource } from "../../src/folder.ts";
import { LocalIndex } from "../../src/local.ts";
import { defaultModelsDir } from "../../src/paths.ts";
import { ScriptedEmbedder } from "../../src/scripted.ts";
import { loadSiglip2 } from "../../src/siglip2.ts";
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

async function prepare(folder: string, fixture: boolean) {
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

async function run(root: string, fixture: boolean) {
  const folder = join(root, "documents");
  await mkdir(folder);
  const { documents, queries, bytes } = await prepare(folder, fixture);
  const embedder = fixture ? new ScriptedEmbedder() : await loadSiglip2(defaultModelsDir());
  const index = await LocalIndex.open({
    dir: join(root, "index"),
    fields: FOLDER_FIELDS,
    embedder,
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
    const rankings: Hit[][] = [];
    for (const { query } of queries) {
      const { hits } = await index.find({ words: query, limit: documents.length });
      rankings.push(hits.map(({ id, anchor }) => ({ id, anchor })));
    }
    return {
      quality: score(queries, rankings, documents),
      indexMsPerMB,
      peakRssMB: (process.resourceUsage().maxRSS * 1024) / 1_000_000,
    };
  } finally {
    index.close();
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
    const report = await run(root, values.fixture);
    console.log(JSON.stringify(report, null, 2));
    if (!values.fixture && !values.measure) {
      const failures = regressions(report.quality, await json<Report>("bars.json"));
      if (failures.length) throw new Error(failures.join("\n"));
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}
