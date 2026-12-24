/**
 * Compares Cloudflare's copy of the slim image's model with the one in the image, on the same texts:
 * `node bench/container/same-model.ts --models <dir>`. Documents are embedded with the first and the
 * words of searches with the second, so a change of either would spoil searches without an error.
 */
import { parseArgs } from "node:util";
import { cosine } from "../../src/embedder.ts";
import { hostedEmbedder } from "../../src/index.ts";
import { BGE_MANIFEST } from "../../src/model-manifest.ts";
import { setupModel } from "../../src/setup.ts";
import { loadTextModel } from "../../src/text-model.ts";
import { HOSTED } from "./build.ts";
import { sentences } from "./collection.ts";

/** The copy in the image has shorter numbers: against the full weights the lowest was 0.980. */
const LOWEST = 0.97;

const { values } = parseArgs({ options: { models: { type: "string" } } });
if (!values.models) throw new Error("Give --models");
await setupModel({ modelsDir: values.models, manifest: BGE_MANIFEST });
const here = await loadTextModel(values.models, BGE_MANIFEST);
const there = hostedEmbedder({ ...HOSTED, key: { keyEnv: "CLOUDFLARE_API_TOKEN" } });
const lines = await sentences();
const texts = [
  ...lines.filter((_, i) => i % Math.ceil(lines.length / 80) === 0),
  ...Array.from({ length: 10 }, (_, i) => lines.slice(i * 12, i * 12 + 12).join(" ")),
];
const [a, b] = await Promise.all([here.embedTexts(texts), there.embedTexts(texts)]);
const same = a.map((v, i) => cosine(v, b[i]!)).sort((x, y) => x - y);
console.log(
  `Same model: ${texts.length} texts, cosine from ${same[0]!.toFixed(4)}, median ${same[texts.length >> 1]!.toFixed(4)}`,
);
if (!(same[0]! >= LOWEST)) throw new Error(`The two copies differ: below ${LOWEST}`);
