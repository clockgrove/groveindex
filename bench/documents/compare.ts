import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultModelsDir } from "../../src/paths.ts";
import { setupModel } from "../../src/setup.ts";
import { loadReranker, loadTextModel } from "../../src/text-model.ts";
import candidates from "./candidates.json" with { type: "json" };
import { prepare, run } from "./run.ts";

const modelsDir = defaultModelsDir();
const root = await mkdtemp(join(tmpdir(), "groveindex-compare-"));
try {
  const folder = join(root, "documents");
  const prepared = await prepare(folder, false);
  await setupModel({ modelsDir, manifest: candidates.reranker });
  const reranker = await loadReranker(modelsDir, candidates.reranker);
  for (const manifest of candidates.encoders) {
    await setupModel({ modelsDir, manifest });
    const embedder = await loadTextModel(modelsDir, manifest);
    const dir = await mkdtemp(join(root, "candidate-"));
    const report = await run(dir, folder, prepared, { embedder, reranker });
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
} finally {
  await rm(root, { recursive: true, force: true });
}
