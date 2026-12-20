/**
 * Pins the model: resolves the Hugging Face commit of `main`, downloads each manifest file at
 * that commit and writes its sha256 and size in bytes into src/model-manifest.json.
 * Run where Hugging Face is reachable; review the diff before committing.
 */
import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import type { ModelManifest } from "../src/model-manifest.ts";

export async function pin(
  manifest: ModelManifest,
  fetchImpl: typeof fetch = fetch,
): Promise<ModelManifest> {
  const api = await fetchImpl(`${manifest.primaryBase}/api/models/${manifest.repo}`);
  if (!api.ok) throw new Error(`${manifest.repo}: ${api.status}`);
  const { sha } = (await api.json()) as { sha: string };
  const files: ModelManifest["files"] = [];
  for (const f of manifest.files) {
    const res = await fetchImpl(
      `${manifest.primaryBase}/${manifest.repo}/resolve/${sha}/${f.path}`,
    );
    if (!res.ok) throw new Error(`${f.path}: ${res.status}`);
    const bytes = Buffer.from(await res.arrayBuffer());
    files.push({
      path: f.path,
      sha256: createHash("sha256").update(bytes).digest("hex"),
      bytes: bytes.length,
    });
  }
  return { ...manifest, revision: sha, files };
}

if (import.meta.main) {
  const path = new URL("../src/model-manifest.json", import.meta.url);
  const pinned = await pin(JSON.parse(await readFile(path, "utf8")));
  for (const f of pinned.files) console.log(f.path, f.sha256, f.bytes);
  await writeFile(path, `${JSON.stringify(pinned, null, 2)}\n`);
}
