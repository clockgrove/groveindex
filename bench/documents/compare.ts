import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadClap } from "../../src/clap.ts";
import { localTextEmbedder } from "../../src/local-endpoint.ts";
import { TEXT_MANIFEST } from "../../src/model-manifest.ts";
import { defaultModelsDir } from "../../src/paths.ts";
import { setupModel } from "../../src/setup.ts";
import { loadSiglip2 } from "../../src/siglip2.ts";
import { loadReranker, loadTextModel } from "../../src/text-model.ts";
import candidates from "./candidates.json" with { type: "json" };
import { benchOptions, prepare, run } from "./run.ts";

const { fixture, textEndpoint, measure } = benchOptions();
if (measure || fixture !== Boolean(textEndpoint)) {
  throw new Error("For a local comparison give --fixture, --text-url and --text-model together.");
}
const modelsDir = defaultModelsDir();
const root = await mkdtemp(join(tmpdir(), "groveindex-compare-"));
try {
  const folder = join(root, "documents");
  const prepared = await prepare(folder, fixture);
  if (textEndpoint) {
    const baseline = await loadTextModel(modelsDir);
    const first = await run(join(root, "default"), folder, prepared, {
      embedder: baseline,
    });
    console.log(JSON.stringify({ model: baseline.id, ...first }));
    const second = await run(join(root, "endpoint"), folder, prepared, {
      embedder: await localTextEmbedder(textEndpoint),
    });
    console.log(JSON.stringify({ model: textEndpoint.model, ...second }));
  } else {
    await setupModel({ modelsDir, manifest: candidates.reranker });
    const embedder = await loadSiglip2(modelsDir);
    const clap = await loadClap(modelsDir);
    const reranker = await loadReranker(modelsDir, candidates.reranker);
    for (const manifest of [TEXT_MANIFEST, ...candidates.encoders]) {
      await setupModel({ modelsDir, manifest });
      const candidate = await loadTextModel(modelsDir, manifest);
      const dir = await mkdtemp(join(root, "candidate-"));
      const report = await run(dir, folder, prepared, {
        embedder,
        spaces: [candidate, clap],
        reranker,
      });
      console.log(
        JSON.stringify({
          model: manifest.id,
          bytes: manifest.files.reduce((n, f) => n + f.bytes, 0),
          reranker: candidates.reranker.id,
          rerankerBytes: candidates.reranker.files.reduce((n, f) => n + f.bytes, 0),
          ...report,
        }),
      );
    }
  }
} finally {
  await rm(root, { recursive: true, force: true });
}
