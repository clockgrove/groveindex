import type { GteRequest } from "./auto-reranker.ts";
import { GTE_RERANKER_MANIFEST } from "./model-manifest.ts";
import { loadReranker } from "./text-model.ts";
import { scoresOf } from "./rerank.ts";

process.once("disconnect", () => process.exit());
try {
  const model = await loadReranker(process.argv[2]!, GTE_RERANKER_MANIFEST, { cudaOnly: true });
  await scoresOf(model, "warm up", ["warm up"]);
  process.on("message", async ({ id, query, texts }: GteRequest) => {
    try {
      process.send!({ id, scores: await scoresOf(model, query, texts) });
    } catch {
      process.exit(1);
    }
  });
  process.send!("ready");
} catch {
  process.exit(1);
}
