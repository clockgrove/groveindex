/** Which local reranker, reading how much, puts the right document and passage first. */
import { appendFile, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { availableParallelism, tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { markdownToText } from "@clockgrove/groveconvert";
import { syncSource } from "../../src/contract.ts";
import type { IndexHit } from "../../src/contract.ts";
import { folderSource } from "../../src/folder.ts";
import { HOSTED_RERANKERS, hostedReranker } from "../../src/hosted/reranker.ts";
import {
  BGE_MANIFEST,
  CLAP_MANIFEST,
  MODEL_MANIFEST,
  type ModelManifest,
  RERANKER_MANIFEST,
  TEXT_MANIFEST,
} from "../../src/model-manifest.ts";
import { defaultModelsDir } from "../../src/paths.ts";
import { type Reranker, RERANK_LIMIT } from "../../src/rerank.ts";
import { setupModel } from "../../src/setup.ts";
import { sha256Hex } from "../../src/source.ts";
import { closeIndex, openSurfaceIndex } from "../../src/surface.ts";
import { inBatches, loadReranker, loadTextModel } from "../../src/text-model.ts";
import { mean, percentile, reciprocalRank } from "../metrics.ts";
import { holds, letters, matches, type Query } from "./metrics.ts";
import textModels from "./candidates.json" with { type: "json" };
import candidates from "./rerankers.json" with { type: "json" };
import { corpus, prepare } from "./run.ts";

/** A question, the documents that answer it, and whether a hit is the place that does. */
interface Question {
  query: string;
  ids: string[];
  place(hit: IndexHit): boolean;
}

/** Whether a passage holds a part of an answer: 50 letters of it in a row, or all of a shorter one. */
export function touches(text: string, answers: string[]): boolean {
  // A passage keeps its Markdown, whose links stand between the words of an answer.
  const read = letters(markdownToText(text));
  return answers.some((answer) => {
    const wanted = letters(answer);
    if (wanted.length <= 50) return wanted !== "" && read.includes(wanted);
    for (let at = 0; at + 50 <= wanted.length; at += 5)
      if (read.includes(wanted.slice(at, at + 50))) return true;
    return false;
  });
}

const wikipedia = (rows: { query: string; id: string; answers: string[] }[]): Question[] =>
  rows.map(({ query, id, answers }) => ({
    query,
    ids: [id],
    place: (hit) => hit.id === id && touches(hit.text ?? "", answers),
  }));

const documents = (rows: Query[]): Question[] =>
  rows.map(({ query, answers }) => ({
    query,
    ids: [...new Set(answers.map((a) => a.id))],
    place: (hit) => answers.some((a) => a.id === hit.id && matches(hit.anchor, a.anchor)),
  }));

/** The questions about every second document choose; the others report. */
function halves(questions: Question[]) {
  const ids = [...new Set(questions.map((q) => q.ids[0]!))].sort();
  return questions.map((q) => (ids.indexOf(q.ids[0]!) % 2 === 0 ? "choosing" : "reporting"));
}

/** Any cross-encoder transformers.js runs, with the tokens its own tokenizer puts around a pair. */
async function loadCandidate(modelsDir: string, manifest: ModelManifest): Promise<Reranker> {
  const tjs = await import("@huggingface/transformers");
  const dir = join(modelsDir, manifest.id);
  const tokenizer = await tjs.AutoTokenizer.from_pretrained(dir, { local_files_only: true });
  const model = await tjs.AutoModelForSequenceClassification.from_pretrained(dir, {
    local_files_only: true,
    dtype: "q8",
    device: "cpu",
    session_options: {
      intraOpNumThreads: Math.min(4, availableParallelism()),
      interOpNumThreads: 1,
    },
  });
  return async (query, texts) => {
    const inputs = tokenizer(new Array(texts.length).fill(query), {
      text_pair: texts,
      padding: true,
      truncation: true,
      max_length: 512,
    });
    const { logits } = await model(inputs);
    return Array.from(logits.data as Float32Array);
  };
}

/** The model's scores, each pair scored once and kept in `file`. */
async function remembering(score: Reranker, file: string): Promise<Reranker> {
  const known = new Map<string, number>();
  for (const line of (await readFile(file, "utf8").catch(() => "")).split("\n"))
    if (line) known.set(...(JSON.parse(line) as [string, number]));
  return async (query, texts) => {
    const keys = texts.map((text) => sha256Hex(JSON.stringify([query, text])).slice(0, 24));
    const missing = [...keys.keys()].filter((i) => !known.has(keys[i]!));
    if (missing.length) {
      const scores = await score(
        query,
        missing.map((i) => texts[i]!),
      );
      missing.forEach((i, n) => known.set(keys[i]!, scores[n]!));
      const lines = missing.map((i) => JSON.stringify([keys[i], known.get(keys[i]!)]) + "\n");
      await appendFile(file, lines.join(""));
    }
    return keys.map((key) => known.get(key)!);
  };
}

interface Stored {
  id: string;
  /** The passage with its title and headings before it, as it is embedded. */
  whole: string;
}

/** Each passage's document and whole text. Two documents that hold the same text leave it out. */
async function storedPassages(dir: string): Promise<Map<string, Stored | undefined>> {
  const { connect } = await import("@lancedb/lancedb");
  const db = await connect(dir);
  const found = new Map<string, Stored | undefined>();
  for (const name of (await db.tableNames()).filter((name) => name.startsWith("rows_"))) {
    const rows = await (await db.openTable(name))
      .query()
      .select(["id", "text", "_searchText"])
      .toArray();
    for (const { id, text, _searchText: whole } of rows) {
      if (!text) continue;
      const had = found.get(text);
      found.set(text, found.has(text) && had?.id !== id ? undefined : { id, whole: whole ?? text });
    }
  }
  return found;
}

/**
 * What decides the order of documents: the model alone, the model and the order before it alike, or
 * that order alone. The model always picks each document's passage.
 */
type Order = "model" | "blend" | "passage";

/** Orders documents by `order`, given each text's document. */
function ordering(
  score: Reranker,
  order: Order,
  passages: Map<string, Stored | undefined>,
): Reranker {
  if (order === "model") return score;
  return async (query, texts) => {
    const scores = await score(query, texts);
    // The passages of a document follow each other. One of no known document stays with the one before.
    let at = -1;
    let last: string | undefined;
    const groups = texts.map((text) => {
      const id = passages.get(text)?.id;
      if (at < 0 || (id !== undefined && id !== last)) at++;
      last = id ?? last;
      return at;
    });
    const best = Array.from({ length: at + 1 }, (_, group) =>
      Math.max(...scores.filter((_, i) => groups[i] === group)),
    );
    const ranked = [...best.keys()].sort((a, b) => best[b]! - best[a]!);
    const total = best.map(
      (_, group) => 1 / (61 + group) + (order === "blend" ? 1 / (61 + ranked.indexOf(group)) : 0),
    );
    return scores.map((score, i) => total[groups[i]!]! + 1e-9 * (score - best[groups[i]!]!));
  };
}

const { values } = parseArgs({
  options: {
    wikipedia: { type: "string" },
    text: { type: "string", default: "all-MiniLM-L6-v2" },
    index: { type: "string" },
    scores: { type: "string" },
    models: { type: "string", default: defaultModelsDir() },
    reranker: { type: "string", multiple: true, default: [RERANKER_MANIFEST.id] },
    read: { type: "string", default: "10x1,10x2,10x3,20x1,20x2,20x4" },
    questions: { type: "string" },
    details: { type: "string" },
    plain: { type: "boolean", default: false },
    whole: { type: "boolean", default: false },
    headings: { type: "boolean", default: false },
    language: { type: "boolean", default: false },
    order: { type: "string", default: "model" },
    time: { type: "boolean", default: false },
    "index-only": { type: "boolean", default: false },
  },
});
const root = await mkdtemp(join(tmpdir(), "groveindex-rerankers-"));
const encoder = [TEXT_MANIFEST, BGE_MANIFEST, ...textModels.encoders].find(
  ({ id }) => id === values.text,
);
if (!encoder) throw new Error(`There is no text model ${values.text}.`);
const settings = values.read.split(",").map((read) => read.split("x").map(Number));
let score: Reranker = async (_, texts) => texts.map((_, i) => -i);
let reads = RERANK_LIMIT;
let passages = 1;
const reranker = Object.defineProperties(((query, texts) => score(query, texts)) as Reranker, {
  documents: { get: () => reads },
  passages: { get: () => passages },
  headings: { get: () => values.headings },
  language: { get: () => (values.language ? "en" : undefined) },
});
try {
  let folder: string;
  let questions: Question[];
  if (values.wikipedia !== undefined) {
    folder = join(values.wikipedia, "articles");
    questions = wikipedia(
      JSON.parse(await readFile(join(values.wikipedia, "queries.json"), "utf8")),
    );
  } else {
    folder = join(values.index ?? root, "documents");
    if (values.index !== undefined) await mkdir(values.index, { recursive: true });
    if (!(await stat(folder).catch(() => undefined))) await prepare(folder, false);
    questions = documents((await corpus()).queries);
  }
  const half = halves(questions);
  // Articles have no images or sound, so the text model alone ranks them as the default setup does.
  const alone = encoder !== TEXT_MANIFEST || values.wikipedia !== undefined;
  const needed = [encoder, ...(alone ? [] : [MODEL_MANIFEST, CLAP_MANIFEST])];
  for (const manifest of needed) await setupModel({ modelsDir: values.models, manifest });
  const index = await openSurfaceIndex({
    folder,
    index: join(values.index ?? root, "index"),
    models: alone ? join(root, "none") : values.models,
    ...(alone && { embedder: await loadTextModel(values.models, encoder) }),
    rerankWith: reranker,
  });
  try {
    const started = performance.now();
    await syncSource(
      index,
      folderSource(folder, { stateDir: join(values.index ?? root, "state") }),
    );
    const status = await index.status();
    console.error(`synced in ${Math.round((performance.now() - started) / 1000)} s`, status);
    const asked = Number(values.questions ?? questions.length);
    const step = questions.length / asked;
    const chosen = Array.from({ length: asked }, (_, i) => Math.floor(i * step));
    const details: object[] = [];
    /** The median times of a search, and of the scoring in it. */
    async function time(name: string) {
      const total: number[] = [];
      const scoring: number[] = [];
      const read: number[] = [];
      const inner = score;
      score = async (query, texts) => {
        const start = performance.now();
        const scores = await inner(query, texts);
        scoring.push(performance.now() - start);
        read.push(texts.length);
        return scores;
      };
      await index.find({ words: "warm up", limit: 10 });
      scoring.length = read.length = 0;
      for (const at of chosen) {
        const start = performance.now();
        await index.find({ words: questions[at]!.query, limit: 10 });
        total.push(performance.now() - start);
      }
      score = inner;
      console.log(
        JSON.stringify({
          reranker: name,
          plain: values.plain,
          documents: reads,
          passages,
          processors: availableParallelism(),
          meanPassages: mean(read),
          searchP50: Math.round(percentile(total, 0.5)),
          searchP95: Math.round(percentile(total, 0.95)),
          scoringP50: Math.round(percentile(scoring, 0.5)),
          scoringP95: Math.round(percentile(scoring, 0.95)),
        }),
      );
    }
    async function measure(name: string, order: Order = "model") {
      if (values.time) return time(name);
      const rows: ({ half: string } & Record<
        "at" | "found" | "mrr" | "document" | "place" | "place3",
        number
      >)[] = [];
      for (const at of chosen) {
        const { query, ids, place } = questions[at]!;
        const { hits } = await index.find({ words: query, limit: 20 });
        rows.push({
          at,
          half: half[at]!,
          found: Number(hits.slice(0, 10).some((hit) => ids.includes(hit.id))),
          mrr: reciprocalRank(
            hits.map((hit) => hit.id),
            ids,
          ),
          document: Number(ids.includes(hits[0]?.id ?? "")),
          place: Number(hits[0] !== undefined && place(hits[0])),
          place3: Number(hits.slice(0, 3).some((hit) => place(hit))),
        });
      }
      details.push({
        name,
        order,
        whole: values.whole,
        plain: values.plain,
        documents: reads,
        passages,
        rows,
      });
      if (values.details) await writeFile(values.details, JSON.stringify(details));
      const of = (kept: typeof rows) => ({
        count: kept.length,
        ...Object.fromEntries(
          (["found", "mrr", "document", "place", "place3"] as const).map((key) => [
            key,
            Number(mean(kept.map((row) => row[key])).toFixed(4)),
          ]),
        ),
      });
      console.log(
        JSON.stringify({
          library: values.wikipedia === undefined ? "documents" : "wikipedia",
          text: values.text,
          reranker: name,
          plain: values.plain,
          whole: values.whole,
          order,
          documents: reads,
          passages,
          all: of(rows),
          choosing: of(rows.filter((row) => row.half === "choosing")),
          reporting: of(rows.filter((row) => row.half === "reporting")),
        }),
      );
    }
    if (!values["index-only"]) await measure("none");
    const passagesOf = await storedPassages(join(values.index ?? root, "index"));
    for (const id of values["index-only"] ? [] : values.reranker) {
      let loaded: Reranker;
      if (Object.hasOwn(HOSTED_RERANKERS, id)) {
        const name = id as keyof typeof HOSTED_RERANKERS;
        // Billed. The scores are kept in `--scores`, so a second run pays nothing.
        loaded = hostedReranker(name, {
          retention: HOSTED_RERANKERS[name].zeroRetention ? "zero" : "provider-terms",
          timeoutMs: 60_000,
          onUsage: (usage) => console.error(JSON.stringify(usage)),
        });
      } else {
        const manifest =
          id === RERANKER_MANIFEST.id ? RERANKER_MANIFEST : candidates.find((c) => c.id === id);
        if (!manifest) throw new Error(`There is no candidate ${id}.`);
        await setupModel({ modelsDir: values.models, manifest });
        loaded =
          id === RERANKER_MANIFEST.id
            ? await loadReranker(values.models)
            : inBatches(await loadCandidate(values.models, manifest));
      }
      // Without its Markdown a passage is shorter, and a link's address is not read as words.
      const read = (text: string) => {
        const whole = values.whole ? (passagesOf.get(text)?.whole ?? text) : text;
        return values.plain ? markdownToText(whole) : whole;
      };
      const model: Reranker = (query, texts) => loaded(query, texts.map(read));
      const file = [
        id,
        values.headings && "headings",
        values.whole && "whole",
        values.plain && "plain",
      ]
        .filter(Boolean)
        .join("-");
      const scored = values.time
        ? model
        : await remembering(model, join(values.scores ?? root, `${file}.jsonl`));
      for (const by of values.order.split(",") as Order[]) {
        score = ordering(scored, by, passagesOf);
        for (const [documents = RERANK_LIMIT, perDocument = 1] of settings) {
          reads = documents;
          passages = perDocument;
          await measure(id, by);
        }
      }
    }
  } finally {
    await closeIndex(index);
  }
} finally {
  await rm(root, { recursive: true, force: true });
}
