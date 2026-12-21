/**
 * Labels the bench's by-words relevance from the images, in two runs, each saving the manifest:
 *
 * - `node bench/judge-relevance.ts --pool --embedder siglip2 --models <dir>` sets each written
 *   query's candidates: the union of the top POOL_DEPTH of every ranking the bench scores. No model
 *   call; `--embedder scripted` runs offline.
 * - `node bench/judge-relevance.ts --provider gateway [--judge structured|decision] [--model <id>]
 *   --max-calls <n>` judges each candidate not yet judged, one call each, saving after every answer.
 *   `structured` (the default) asks a vision model through structured output; `decision` asks one of
 *   the gateway's decision models. The committed judgements use `structured`.
 *   It prints how many calls it will make before the first and stops at `--max-calls` (default
 *   2000). Without `--provider` it only prints that count; `--provider scripted` judges offline.
 *
 * `--sample <n> [--seed s]` prints a seeded sample of judgements to check against the images;
 * `--mark <query:image,...> --by <name>` records that a person did. The key comes from
 * AI_GATEWAY_API_KEY and an optional endpoint from AI_GATEWAY_BASE_URL.
 */
import { readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { ScriptedEmbedder } from "../src/scripted.ts";
import { cloudflareOptions, cloudflareRanking, cloudflareRow } from "./cloudflare.ts";
import { fetchImages, type ImageSource } from "./fetch.ts";
import { checkManifest, droppedQueries, relevantOf, unjudged, type Manifest } from "./manifest.ts";
import {
  DECISION_JUDGE_MODEL,
  endpointLine,
  gatewayJudge,
  parseCap,
  structuredJudge,
} from "./model-client.ts";
import {
  judgementSample,
  judgeRelevance,
  markJudgementsChecked,
  poolCandidates,
  type RelevanceJudge,
  ScriptedJudge,
  STRUCTURED_JUDGE_MODEL,
} from "./relevance.ts";

const { values } = parseArgs({
  options: {
    ...cloudflareOptions,
    manifest: { type: "string", default: join(import.meta.dirname, "manifest.json") },
    images: { type: "string", default: join(import.meta.dirname, ".cache") },
    pool: { type: "boolean", default: false },
    embedder: { type: "string", default: "scripted" },
    models: { type: "string" },
    force: { type: "boolean", default: false },
    provider: { type: "string" },
    judge: { type: "string", default: "structured" },
    model: { type: "string" },
    "max-calls": { type: "string", default: "2000" },
    sample: { type: "string" },
    seed: { type: "string", default: "spot-check" },
    mark: { type: "string" },
    by: { type: "string" },
  },
});

const path = values.manifest as string;
const manifest = JSON.parse(await readFile(path, "utf8")) as Manifest;
const save = async () => {
  // Write beside, then rename: an interrupted save never leaves a half-written manifest.
  await writeFile(`${path}.tmp`, `${JSON.stringify(manifest, null, 2)}\n`);
  await rename(`${path}.tmp`, path);
};

/** Offline: no download; an image's "bytes" are its label's own words, as write-card-texts.ts does. */
function labelSource(m: Manifest): ImageSource {
  const labels = new Map(m.labels.map((l) => [l.image, l]));
  return {
    bytes: async (i) =>
      new TextEncoder().encode(
        `a ${labels.get(i.id)?.kind ?? "picture"} image of ${labels.get(i.id)?.group ?? "something"}`,
      ),
  };
}

const byId = new Map(manifest.images.map((i) => [i.id, i]));

if (values.sample) {
  for (const k of judgementSample(manifest, Number(values.sample), values.seed as string)) {
    const [qid, image] = [k.slice(0, k.indexOf(":")), k.slice(k.indexOf(":") + 1)];
    const q = manifest.writtenQueries.find((x) => x.id === qid);
    const j = q?.judgements?.find((x) => x.image === image);
    console.log([k, JSON.stringify(q?.text), byId.get(image)?.url, j?.probability].join("\t"));
  }
} else if (values.mark) {
  if (!values.by) throw new Error("--by names the person who checked");
  markJudgementsChecked(manifest, values.mark.split(","), values.by, new Date().toISOString());
  await save();
} else if (values.pool) {
  const siglip = values.embedder === "siglip2";
  const embedder = siglip
    ? await (await import("../src/siglip2.ts")).loadSiglip2(values.models as string)
    : new ScriptedEmbedder();
  const source = siglip
    ? await fetchImages(manifest, values.images as string)
    : labelSource(manifest);
  const cloudflare = await cloudflareRow("search", values);
  const extraRanking = cloudflare
    ? await cloudflareRanking(cloudflare, manifest, source)
    : undefined;
  const n = await poolCandidates({ manifest, source, embedder, force: values.force, extraRanking });
  await save();
  const sizes = manifest.writtenQueries.map((q) => q.candidates?.length ?? 0);
  console.log(
    `pooled ${n} queries with ${embedder.id}; ${sizes.reduce((a, b) => a + b, 0)} candidates in all`,
  );
} else {
  const provider = values.provider;
  // A cap that is not a whole number of calls is refused: a negative one would slice from the end.
  const maxCalls = parseCap(values["max-calls"] as string);
  let judge: RelevanceJudge | undefined;
  let source: ImageSource | undefined;
  if (provider === "scripted") {
    judge = new ScriptedJudge();
    source = labelSource(manifest);
  } else if (provider === "gateway") {
    const kind = values.judge as string;
    if (kind !== "structured" && kind !== "decision")
      throw new Error(`--judge must be structured or decision, not ${kind}`);
    console.error(endpointLine());
    judge =
      kind === "structured"
        ? structuredJudge(values.model ?? STRUCTURED_JUDGE_MODEL)
        : gatewayJudge(values.model ?? DECISION_JUDGE_MODEL);
    source = await fetchImages(manifest, values.images as string);
  } else if (provider !== undefined) {
    throw new Error(`--provider must be gateway or scripted, not ${provider}`);
  }
  if (!judge || !source) {
    // No provider: count only, no call.
    const left = manifest.writtenQueries.reduce((n, q) => n + unjudged(q).length, 0);
    const unpooled = manifest.writtenQueries.filter((q) => q.candidates === undefined).length;
    if (unpooled > 0)
      console.log(`${unpooled} written queries are not pooled yet: run --pool first`);
    console.log(
      `${Math.min(left, maxCalls)} judge calls would be made (${left} candidates not judged, cap ${maxCalls}); pass --provider gateway to make them`,
    );
  } else {
    const { judged, left } = await judgeRelevance({
      manifest,
      source,
      judge,
      maxCalls,
      onPlan: (calls, toJudge) =>
        console.log(
          `making ${calls} judge calls (${toJudge} candidates not judged, cap ${maxCalls})`,
        ),
      // Save after every answer: a failure late in the run loses nothing already paid for.
      onJudged: save,
    });
    await save();
    console.log(
      left > 0
        ? `judged ${judged}; stopped at the cap with ${left} left: run again to go on`
        : `judged ${judged}; every candidate is judged`,
    );
    for (const q of droppedQueries(manifest))
      console.log(`dropped ${q.id} ${JSON.stringify(q.text)}: ${relevantOf(q).length} relevant`);
    console.log(`problems: ${JSON.stringify(checkManifest(manifest, { cardsPending: true }))}`);
  }
}
