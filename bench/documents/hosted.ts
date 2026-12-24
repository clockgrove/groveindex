// Scores one hosted embedder on the document bench, and adds what the service reported it used.
// `local` scores the default text encoder the same way. See docs/bench.md.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { hostedEmbedder } from "../../src/hosted/embedder.ts";
import type { RouteName } from "../../src/hosted/route.ts";
import { defaultModelsDir } from "../../src/paths.ts";
import { loadTextModel } from "../../src/text-model.ts";
import { prepare, run } from "./run.ts";

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    "embedder-key-env": { type: "string" },
    "embedder-dimension": { type: "string" },
    "allow-retention": { type: "boolean", default: false },
    /** Send one request with two texts, and score nothing. */
    once: { type: "boolean", default: false },
  },
});
const [name = ""] = positionals;
const [route, vendor, ...model] = name.split("/");
const { "embedder-key-env": keyEnv, "embedder-dimension": dimension } = values;
if (name !== "local" && (!vendor || model.length === 0 || !keyEnv))
  throw new Error("Give <route>/<vendor>/<model> and --embedder-key-env, or local.");
const hosted =
  name === "local"
    ? undefined
    : hostedEmbedder({
        route: route as RouteName,
        vendor: vendor as string,
        model: model.join("/"),
        key: { keyEnv: keyEnv as string },
        ...(dimension !== undefined && { dimension: Number(dimension) }),
        // The bench gives text, and only text is compared.
        inputs: ["text"],
        retention: values["allow-retention"] ? "provider-terms" : "zero",
      });
if (values.once) {
  const vectors = await hosted!.embedTexts(["a red bicycle", "a quarterly budget"]);
  console.log(JSON.stringify({ name, vectors: vectors.length, usage: hosted!.usage }, null, 2));
} else {
  const root = await mkdtemp(join(tmpdir(), "groveindex-hosted-"));
  try {
    const folder = join(root, "documents");
    const prepared = await prepare(folder, false);
    const report = await run(root, folder, prepared, {
      embedder: hosted ?? (await loadTextModel(defaultModelsDir())),
    });
    let promptTokens: number | "unknown" = 0;
    for (const u of hosted?.usage ?? [])
      promptTokens =
        promptTokens === "unknown" || u.promptTokens === undefined
          ? "unknown"
          : promptTokens + u.promptTokens;
    console.log(
      JSON.stringify(
        { name, ...report, ...(hosted && { promptTokens, ...hosted.spent() }) },
        null,
        2,
      ),
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}
