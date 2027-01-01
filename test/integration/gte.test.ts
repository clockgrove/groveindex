import assert from "node:assert/strict";
import { mkdir, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { AutoTokenizer } from "@huggingface/transformers";
import {
  GTE_RERANKER_MANIFEST as manifest,
  loadReranker,
  withDevice,
  modelFolder,
} from "../../src/index.ts";
import { readProviders, recordProvider } from "../../src/device.ts";
import { gtePairs } from "../../src/gte.ts";
import { cleanup, tempDir } from "../helpers/fixture.ts";
import { gidx } from "../helpers/gidx.ts";

// The Linux platforms job in release-suite.yml, or GROVEINDEX_TEST_GTE=1 locally.
const enabled =
  process.env.GROVEINDEX_TEST_GTE === "1" ||
  (process.env.GITHUB_JOB === "platforms" && process.platform === "linux");
test("GTE setup, tokenizer pairs, PyTorch CPU scores and local find", {
  skip: !enabled,
}, async (t) => {
  const root = await tempDir("gte");
  t.after(() => cleanup(root));
  const models = join(root, "models");
  const flags = ["--models", models, "--device", "cpu", "--reranker", manifest.id];
  const setup = await gidx(["setup", ...flags]);
  assert.equal(setup.code, 0, setup.stderr);
  const dir = modelFolder(models, manifest);
  assert.deepEqual(await readdir(join(dir, "onnx")), ["model.onnx"]);
  const tokenizer = await AutoTokenizer.from_pretrained(dir, { local_files_only: true });
  const query = "Where is Paris?";
  const texts = [
    "Paris is in France.",
    "The capital of Italy is Rome.",
    "Paris, Texas is in the United States.",
    "The train arrives at noon.",
    "France has a capital city called Paris on the Seine.",
    "A café near the station.",
  ];
  // AutoTokenizer(query, text) and AutoModelForSequenceClassification.eval()
  // on the pinned safetensors, transformers 5.27.1, PyTorch 2.16 CPU.
  assert.deepEqual(
    gtePairs(tokenizer, query, [texts[5]!])[0]!.ids,
    [50281, 7161, 310, 7785, 32, 50282, 34, 36241, 2822, 253, 4660, 15, 50282],
  );
  const long = " Paris".repeat(600);
  assert.equal(gtePairs(tokenizer, query, [long])[0]!.ids.length, 6 + 256 + 1);
  assert.equal(gtePairs(tokenizer, query, [long], 512)[0]!.ids.length, 6 + 512 + 1);
  const reference = [3.326529, 1.299597, 1.70957, 0.675809, 1.883698, 0.297257];
  const rank = await withDevice("cpu", () => loadReranker(models, manifest));
  assert.equal(rank.provider, "cpu");
  assert.deepEqual(await rank(query, []), []);
  const [scores] = await Promise.all([rank(query, [...texts, ...texts, ...texts]), rank.dispose()]);
  assert.equal(scores.length, 18);
  scores.forEach((score, i) =>
    assert.ok(Math.abs(score - reference[i % 6]!) <= 0.05, `pair ${i}: ${score}`),
  );
  const [again] = await rank(query, [texts[0]!]);
  assert.ok(Math.abs(again! - reference[0]!) <= 0.05);
  await rank.dispose();
  const limited = await withDevice("cpu", () =>
    loadReranker(models, manifest, { maxTextTokens: 1 }),
  );
  const clipped = await limited(query, ["Paris is in France.", "Paris is in Texas."]);
  assert.equal(clipped[0], clipped[1]);
  await limited.dispose();
  const folder = join(root, "docs");
  await mkdir(folder);
  await writeFile(join(folder, "paris.txt"), texts[0]!);
  const local = [
    "--state",
    join(root, "state"),
    "--folder",
    folder,
    "--index",
    join(root, "index"),
    "--embedder",
    "scripted",
  ];
  const indexed = await gidx(["index", ...local]);
  assert.equal(indexed.code, 0, indexed.stderr);
  // An eager load preserves the old observation. Only inference replaces it.
  await recordProvider(models, "reranker", "dml");
  const found = await gidx(["find", query, ...local, ...flags]);
  assert.equal(found.code, 0, found.stderr);
  assert.equal((await readProviders(models)).reranker, "cpu");
  assert.match(found.stdout, /paris.txt/);
});
