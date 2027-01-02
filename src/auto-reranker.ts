import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { GTE_RERANKER_MANIFEST, providerManifest } from "./model-manifest.ts";
import { exists, installManifest, type SetupOptions } from "./setup.ts";

const manifest = providerManifest(GTE_RERANKER_MANIFEST, "cuda");
const disabled = (dir: string) => join(dir, ".no-rerank");

export async function setupAutoReranker(
  options: SetupOptions,
  choice: boolean | "remembered",
  cuda: boolean,
) {
  const path = disabled(options.modelsDir);
  if (choice === false) {
    await mkdir(options.modelsDir, { recursive: true });
    await writeFile(path, "");
    return;
  }
  if (choice === true) await rm(path, { force: true });
  if (!cuda || (await exists(path))) return;
  options.onProgress?.(`${manifest.id}: 16-bit weights, 300 MB`);
  await installManifest(options, manifest);
  return { id: manifest.id, bytes: manifest.files.reduce((sum, f) => sum + f.bytes, 0) };
}
