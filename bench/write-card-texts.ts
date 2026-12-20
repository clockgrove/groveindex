/**
 * Writes the card texts into the manifest with a vision model:
 * `node bench/write-card-texts.ts --provider gateway --model <id>`.
 * `--provider scripted` runs offline. `--max-calls` caps the vision calls of one run (default 700).
 * The key comes from AI_GATEWAY_API_KEY and an optional endpoint from AI_GATEWAY_BASE_URL; the
 * endpoint's host and the key's variable name are printed before the first call, never the key.
 * `--sample <n> [--seed s]` prints the image ids a person should spot-check;
 * `--mark <id,id> --by <name>` records that they did.
 */
import { readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { parseArgs } from "node:util";
import {
  BACKGROUND_NOTE,
  CARD_PROMPT,
  markSpotChecked,
  ScriptedVision,
  spotCheckSample,
  type VisionProvider,
  writeCardTexts,
} from "./card-text.ts";
import { fetchImages } from "./fetch.ts";
import { checkManifest, type Manifest } from "./manifest.ts";
import { endpointLine, gatewayVision, parseCap } from "./model-client.ts";

const { values } = parseArgs({
  options: {
    manifest: { type: "string", default: join(import.meta.dirname, "manifest.json") },
    images: { type: "string", default: join(import.meta.dirname, ".cache") },
    provider: { type: "string", default: "gateway" },
    model: { type: "string", default: "anthropic/claude-sonnet-5-5" },
    force: { type: "boolean", default: false },
    "max-calls": { type: "string", default: "700" },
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

if (values.sample) {
  console.log(spotCheckSample(manifest, Number(values.sample), values.seed as string).join("\n"));
} else if (values.mark) {
  if (!values.by) throw new Error("--by names the person who checked");
  markSpotChecked(manifest, values.mark.split(","), values.by, new Date().toISOString());
  await save();
} else {
  const maxCalls = parseCap(values["max-calls"] as string);
  const scripted = values.provider === "scripted";
  if (!scripted && values.provider !== "gateway")
    throw new Error(`--provider must be gateway or scripted, not ${values.provider}`);
  // Offline on the scripted provider: no download; its "image" is the label's own words.
  const labels = new Map(manifest.labels.map((l) => [l.image, l]));
  const source = scripted
    ? {
        bytes: async (i: { id: string }) =>
          new TextEncoder().encode(
            `a ${labels.get(i.id)?.category ?? "game asset"} from the ${labels.get(i.id)?.pack ?? "library"} pack`,
          ),
      }
    : await fetchImages(manifest, values.images as string);
  let provider: VisionProvider;
  if (scripted) {
    provider = new ScriptedVision();
  } else {
    console.error(endpointLine());
    provider = await gatewayVision(values.model as string);
  }
  const n = await writeCardTexts({
    manifest,
    source,
    provider,
    // The scripted provider keeps the bare prompt its fixture records.
    prompt: scripted ? CARD_PROMPT : `${CARD_PROMPT} ${BACKGROUND_NOTE}`,
    force: values.force,
    maxCalls,
    // Save after every text: a failure late in the run loses nothing already paid for.
    onWritten: save,
  });
  await save();
  console.log(`wrote ${n} card texts; problems: ${JSON.stringify(checkManifest(manifest))}`);
}
