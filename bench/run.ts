/**
 * `node bench/run.ts [--fixture] [--manifest p] [--images dir]
 * [--embedder siglip2|scripted] [--models dir] [--fail-on-miss]`. With --fail-on-miss it exits 1 when a
 * bar that counts on this machine is missed (see `missedBars`). By look searches the manifest's own
 * labelled images. Every run syncs through the index contract into a `LanceStore` in a
 * temporary folder and searches through the index's find.
 */
import { parseArgs } from "node:util";
import { join } from "node:path";
import type { Embedder } from "../src/embedder.ts";
import { ScriptedEmbedder } from "../src/scripted.ts";
import { readBars } from "./bars.ts";
import { formatReport, missedBars, runBench } from "./bench.ts";
import { writeCardTexts, ScriptedVision } from "./card-text.ts";
import { fetchImages } from "./fetch.ts";
import { buildFixtureManifest, fixtureSource } from "./fixture.ts";
import { checkManifest, readManifest, wordsLabelProblems } from "./manifest.ts";
import { judgeRelevance, poolCandidates, ScriptedJudge } from "./relevance.ts";

import {
  cloudflareOptions,
  cloudflareRanking,
  cloudflareRow,
  cloudflareSearch,
} from "./cloudflare.ts";

const { values } = parseArgs({
  options: {
    ...cloudflareOptions,
    fixture: { type: "boolean", default: false },
    manifest: { type: "string", default: join(import.meta.dirname, "manifest.json") },
    images: { type: "string", default: join(import.meta.dirname, ".cache") },
    embedder: { type: "string", default: "scripted" },
    models: { type: "string" },
    pad: { type: "string", default: "10000" },
    "fail-on-miss": { type: "boolean", default: false },
  },
});

const cloudflare = await cloudflareRow("search", values);
const bars = await readBars();
const padTo = Number(values.pad);
let embedder: Embedder;
if (values.embedder === "siglip2") {
  const { loadSiglip2 } = await import("../src/siglip2.ts");
  embedder = await loadSiglip2(values.models as string);
} else embedder = new ScriptedEmbedder();

let manifest;
let source;
let pooled;
if (values.fixture) {
  manifest = buildFixtureManifest();
  source = fixtureSource();
  await writeCardTexts({ manifest, source, provider: new ScriptedVision() });
  // Relevance offline: pooled with the scripted embedder, judged by the scripted judge.
  if (cloudflare) pooled = await cloudflareRanking(cloudflare, manifest, source);
  await poolCandidates({ manifest, source, embedder, extraRanking: pooled });
  await judgeRelevance({ manifest, source, judge: new ScriptedJudge() });
} else {
  manifest = await readManifest(values.manifest as string);
  // Shipped mode needs a written card text per image: refuse rather than measure without them.
  // By words needs every pooled candidate judged, and no rule-made label left.
  const problems = [...checkManifest(manifest), ...wordsLabelProblems(manifest, { embedder })];
  if (problems.length > 0) {
    console.error(`the manifest is not ready to measure:\n${problems.slice(0, 10).join("\n")}`);
    process.exit(1);
  }
  // Each image once, checked by sha256.
  source = await fetchImages(manifest, values.images as string);
}

const report = await runBench({
  manifest,
  source,
  embedder,
  bars,
  padTo,
  // Only the offline fixture is judged by the scripted judge.
  scriptedJudgements: values.fixture === true,
});
for (const line of formatReport(report)) console.log(line);
const missed = missedBars(report);
if (cloudflare) {
  const row = await cloudflareSearch(cloudflare, manifest, source, bars, pooled);
  console.log(JSON.stringify(row));
  if (!row.pass && values["fail-on-miss"]) process.exitCode = 1;
}
if (values["fail-on-miss"] && missed.length > 0) {
  console.error(
    `missed ${missed.length} bar(s): ${missed.map((e) => `${e.bar} ${e.measured} (${e.target})`).join(", ")}`,
  );
  process.exit(1);
}
