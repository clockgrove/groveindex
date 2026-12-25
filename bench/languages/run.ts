/**
 * Search quality by language, on Belebele: the same passages and questions in every language, so a
 * difference between two languages is the search's and not the set's.
 *
 * `node bench/languages/run.ts [--model <candidate>] [--cloudflare live|replay --cloudflare-recording p]
 * [--language <code>]... [--questions <n>] [--reranker none|<module>] [--json p]`, or `--fixture`
 * offline. See docs/bench.md.
 */
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import type { Embedder } from "../../src/embedder.ts";
import { TEXT_MANIFEST } from "../../src/model-manifest.ts";
import { defaultModelsDir } from "../../src/paths.ts";
import { type Reranker, rerankerOf } from "../../src/rerank.ts";
import { ScriptedEmbedder } from "../../src/scripted.ts";
import { setupModel } from "../../src/setup.ts";
import { closeIndex, openSurfaceIndex } from "../../src/surface.ts";
import { loadReranker, loadTextModel } from "../../src/text-model.ts";
import { cloudflareOptions, cloudflareRow } from "../cloudflare.ts";
import candidates from "../documents/candidates.json" with { type: "json" };
import { reciprocalRank } from "../metrics.ts";
import bars from "./bars.json" with { type: "json" };
import set from "./set.json" with { type: "json" };

/** One language's passages and questions; the ids are the same in every language. */
export interface LanguageSet {
  passages: Map<string, string>;
  questions: { id: string; passage: string; text: string }[];
}

interface Row {
  link: string;
  question_number: number;
  flores_passage: string;
  question: string;
}

/** The rows of one language's file. A passage is known by the page it was taken from. */
export function languageSet(rows: Row[]): LanguageSet {
  const passages = new Map<string, string>();
  const questions = rows.map((row) => {
    const passage = createHash("sha256").update(row.link).digest("hex").slice(0, 12);
    const known = passages.get(passage);
    if (known !== undefined && known !== row.flores_passage)
      throw new Error(`Two passages from ${row.link}`);
    passages.set(passage, row.flores_passage);
    return { id: `${passage}-${row.question_number}`, passage, text: row.question };
  });
  questions.sort((a, b) => (a.id < b.id ? -1 : 1));
  return { passages, questions };
}

/** The first `limit` questions, the same in every language, and whether that leaves any out. */
export function limited(sets: Map<string, LanguageSet>, limit = Number.POSITIVE_INFINITY) {
  return {
    sets: new Map(
      [...sets].map(([language, { passages, questions }]) => [
        language,
        { passages, questions: questions.slice(0, limit) },
      ]),
    ),
    cut: [...sets.values()].some(({ questions }) => questions.length > limit),
  };
}

/** The sets of these languages, or of all. */
async function download(languages?: string[]): Promise<Map<string, LanguageSet>> {
  const unknown = languages?.find((code) => !set.files.some(({ language }) => language === code));
  if (unknown !== undefined) throw new Error(`The set has no language ${unknown}`);
  const sets = new Map<string, LanguageSet>();
  for (const file of set.files) {
    if (languages && !languages.includes(file.language)) continue;
    const response = await fetch(`${set.source}/resolve/${set.revision}/${file.path}`, {
      signal: AbortSignal.timeout(120_000),
    });
    if (!response.ok) throw new Error(`${file.path}: HTTP ${response.status}`);
    const data = Buffer.from(await response.arrayBuffer());
    if (createHash("sha256").update(data).digest("hex") !== file.sha256)
      throw new Error(`${file.path}: sha256 mismatch`);
    const lines = data.toString("utf8").trim().split("\n");
    sets.set(file.language, languageSet(lines.map((line) => JSON.parse(line) as Row)));
  }
  return sets;
}

/** Two passages in two languages, for the offline run. */
function fixtureSets(): Map<string, LanguageSet> {
  const rows = (texts: [string, string][]) =>
    languageSet(
      texts.map(([flores_passage, question], i) => ({
        link: `fixture:${i}`,
        question_number: 1,
        flores_passage,
        question,
      })),
    );
  return new Map([
    [
      "en",
      rows([
        ["The bakery opens at dawn.", "When does the bakery open?"],
        ["The library lends films.", "What does the library lend?"],
      ]),
    ],
    [
      "ja",
      rows([
        ["パン屋は夜明けに開きます。", "パン屋はいつ開きますか?"],
        ["図書館は映画を貸し出します。", "図書館は何を貸し出しますか?"],
      ]),
    ],
  ]);
}

export interface Estimate {
  mean: number;
  /** Half the width of the 95% confidence interval. */
  within: number;
}

/**
 * The mean and its 95% confidence interval. Questions about one passage tend to succeed or fail
 * together, so the error is taken between passages and not between questions.
 */
export function estimate(values: number[], passages: string[]): Estimate {
  const mean = values.reduce((sum, value) => sum + value, 0) / values.length;
  const off = new Map<string, number>();
  values.forEach((value, i) => {
    const passage = passages[i] as string;
    off.set(passage, (off.get(passage) ?? 0) + value - mean);
  });
  const variance = [...off.values()].reduce((sum, d) => sum + d * d, 0);
  return { mean, within: (1.96 * Math.sqrt(variance)) / values.length };
}

type Mode = "keyword" | "vector" | "hybrid";
interface Score {
  questions: string;
  documents: string;
  search: string;
  mrr: Estimate;
  first: Estimate;
  recall10: Estimate;
  /** MRR less that of the same search with English questions over English documents. */
  overEnglish?: Estimate;
}

export async function measure(
  sets: Map<string, LanguageSet>,
  o: {
    embedder: Embedder;
    reranker?: Reranker;
    /** False: each language's questions search its own documents only. */
    across?: boolean;
  },
): Promise<Score[]> {
  const root = await mkdtemp(join(tmpdir(), "groveindex-languages-"));
  const ranks = new Map<string, number[]>();
  const scores: Score[] = [];
  let reranking = false;
  const { reranker } = o;
  try {
    for (const [documents, { passages }] of sets) {
      const index = await openSurfaceIndex({
        folder: root,
        index: join(root, documents),
        // Explicit encoders must not pick up models installed for images and sound.
        models: join(root, "no-models"),
        embedder: o.embedder,
        ...(reranker && {
          // What the reranker says of itself, such as its language, decides what it is given.
          rerankWith: rerankerOf(
            async (query: string, texts: string[]) =>
              reranking ? reranker(query, texts) : texts.map((_, i) => -i),
            reranker,
          ),
        }),
      });
      try {
        const all = [...passages].map(([id, markdown]) => ({ id, markdown }));
        for (let at = 0; at < all.length; at += 100) await index.put(all.slice(at, at + 100));
        for (const [language, { questions }] of sets) {
          // Every language with itself, and with English both ways.
          if (
            language !== documents &&
            (o.across === false || (language !== "en" && documents !== "en"))
          )
            continue;
          const searches: [string, Mode, boolean][] = [
            ["keyword", "keyword", false],
            ["vector", "vector", false],
            ["both", "hybrid", false],
          ];
          if (reranker) {
            searches.push(["both, reranked", "hybrid", true]);
            if (language === documents) searches.push(["keyword, reranked", "keyword", true]);
          }
          for (const [search, mode, reranked] of searches) {
            reranking = reranked;
            const found: number[] = [];
            for (let at = 0; at < questions.length; at += 4) {
              found.push(
                ...(await Promise.all(
                  questions.slice(at, at + 4).map(async ({ text, passage }) => {
                    const { hits } = await index.find({ words: text, limit: 10, mode });
                    return reciprocalRank(
                      hits.map(({ id }) => id),
                      [passage],
                    );
                  }),
                )),
              );
            }
            ranks.set(`${language} ${documents} ${search}`, found);
            const of = (values: number[]) =>
              estimate(
                values,
                questions.map(({ passage }) => passage),
              );
            const english = ranks.get(`en en ${search}`);
            scores.push({
              questions: language,
              documents,
              search,
              mrr: of(found),
              first: of(found.map((r) => Number(r === 1))),
              recall10: of(found.map((r) => Number(r > 0))),
              ...(english &&
                (language !== "en" || documents !== "en") && {
                  overEnglish: of(found.map((r, i) => r - (english[i] as number))),
                }),
            });
            console.error(language, documents, search, scores.at(-1)?.mrr.mean.toFixed(3));
          }
        }
      } finally {
        await closeIndex(index);
      }
    }
    return scores;
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

/** The bars, of the mean reciprocal rank, that these scores of the default model miss. */
export function missed(scores: Pick<Score, "questions" | "documents" | "search" | "mrr">[]) {
  return bars.flatMap(({ questions, documents, ...searches }) =>
    Object.entries(searches).flatMap(([search, bar]) => {
      const mean = scores.find(
        (s) => s.questions === questions && s.documents === documents && s.search === search,
      )?.mrr.mean;
      if (mean !== undefined && mean >= bar) return [];
      return [`${questions} ${documents} ${search}: ${mean?.toFixed(3) ?? "no score"}, bar ${bar}`];
    }),
  );
}

/** One table for each measure: a row for each pair of languages, a column for each search. */
export function table(scores: Score[], measure: "mrr" | "first" | "recall10"): string {
  const searches = [...new Set(scores.map(({ search }) => search))];
  const rows = Map.groupBy(scores, (s) => `${s.questions} | ${s.documents}`);
  return [
    `| Questions | Documents | ${searches.join(" | ")} |`,
    `| --- | --- |${searches.map(() => " ---: |").join("")}`,
    ...[...rows].map(([pair, row]) => {
      const cells = searches.map((search) => {
        const e = row.find((s) => s.search === search)?.[measure];
        return e ? `${e.mean.toFixed(3)} ± ${e.within.toFixed(3)}` : "";
      });
      return `| ${pair} | ${cells.join(" | ")} |`;
    }),
  ].join("\n");
}

/** Every language's questions search several indexes: each question is embedded once. */
function remembering(embedder: Awaited<ReturnType<typeof loadTextModel>>) {
  const known = new Map<string, Promise<Float32Array>>();
  return {
    ...embedder,
    embedQueries: (texts: string[]) =>
      Promise.all(
        texts.map((text) => {
          const vector =
            known.get(text) ?? embedder.embedQueries([text]).then(([v]) => v as Float32Array);
          known.set(text, vector);
          return vector;
        }),
      ),
  };
}

if (import.meta.main) {
  const { values } = parseArgs({
    options: {
      ...cloudflareOptions,
      fixture: { type: "boolean", default: false },
      model: { type: "string", default: TEXT_MANIFEST.id },
      language: { type: "string", multiple: true },
      questions: { type: "string" },
      reranker: { type: "string" },
      json: { type: "string" },
    },
  });
  const cloudflare = await cloudflareRow("search", values);
  let embedder: Embedder;
  let reranker: Reranker | undefined;
  if (cloudflare) embedder = cloudflare.embedder;
  else if (values.fixture) embedder = new ScriptedEmbedder();
  else {
    const modelsDir = defaultModelsDir();
    const manifest = [TEXT_MANIFEST, ...candidates.encoders].find(({ id }) => id === values.model);
    if (!manifest)
      throw new Error(`--model is ${TEXT_MANIFEST.id} or one of the encoders in candidates.json`);
    await setupModel({ modelsDir, manifest });
    embedder = remembering(await loadTextModel(modelsDir, manifest));
    if (values.reranker === undefined) {
      await setupModel({ modelsDir, manifest: candidates.reranker });
      reranker = await loadReranker(modelsDir, candidates.reranker);
    } else if (values.reranker !== "none") {
      const module = await import(pathToFileURL(resolve(values.reranker)).href);
      reranker = await (module.default as (modelsDir: string) => Promise<Reranker>)(modelsDir);
    }
  }
  const limit = values.questions === undefined ? undefined : Number(values.questions);
  if (limit !== undefined && !(Number.isInteger(limit) && limit > 0))
    throw new Error("--questions takes a whole number above 0");
  const { sets, cut } = limited(
    values.fixture ? fixtureSets() : await download(values.language),
    limit,
  );
  const scores = await measure(sets, { embedder, reranker, across: values.language === undefined });
  await cloudflare?.save();
  const report = {
    model: cloudflare?.label ?? embedder.id,
    requests: cloudflare?.requests,
    scores,
  };
  if (values.json) await writeFile(values.json, JSON.stringify(report, null, 2));
  console.log(`${report.model}${report.requests ? `, ${report.requests} requests` : ""}`);
  for (const measure of ["mrr", "first", "recall10"] as const)
    console.log(`\n${measure}\n\n${table(scores, measure)}`);
  // The bars are of the default model, for every language and question.
  const whole = !values.language && !cut && embedder.id === TEXT_MANIFEST.id;
  const misses = whole ? missed(scores) : [];
  if (misses.length) {
    console.error(`\nmissed ${misses.length} bar(s):\n${misses.join("\n")}`);
    process.exitCode = 1;
  }
}
