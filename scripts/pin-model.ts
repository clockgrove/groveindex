/**
 * Pins a model: resolves the Hugging Face commit of `main`, downloads each manifest file at
 * that commit and writes its sha256 and size in bytes into the manifest's JSON file.
 * Usage: node scripts/pin-model.ts [siglip2|clap|whisper|whisper-large-v3-turbo|moonshine-base]  (default siglip2)
 * Files in Git LFS are not downloaded: an LFS object id is the sha256 of the file's content and
 * its size is the byte count, and setupModel verifies that hash when it downloads the file.
 * Run where Hugging Face is reachable; review the diff before committing.
 */
import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import type { ModelManifest } from "../src/model-manifest.ts";

export const MANIFEST_FILES = {
  siglip2: "../src/model-manifest.json",
  clap: "../src/clap-manifest.json",
  whisper: "../src/whisper-manifest.json",
  "whisper-large-v3-turbo": "../src/whisper-large-v3-turbo-manifest.json",
  "moonshine-base": "../src/moonshine-manifest.json",
} as const;

interface TreeEntry {
  type: string;
  path: string;
  lfs?: { oid: string; size: number } | null;
}

export async function pin(
  manifest: ModelManifest,
  fetchImpl: typeof fetch = fetch,
): Promise<ModelManifest> {
  const api = await fetchImpl(`${manifest.primaryBase}/api/models/${manifest.repo}`);
  if (!api.ok) throw new Error(`${manifest.repo}: ${api.status}`);
  const { sha } = (await api.json()) as { sha: string };
  const treeRes = await fetchImpl(
    `${manifest.primaryBase}/api/models/${manifest.repo}/tree/${sha}?recursive=true`,
  );
  if (!treeRes.ok) throw new Error(`${manifest.repo} tree: ${treeRes.status}`);
  const tree = (await treeRes.json()) as TreeEntry[];
  const files: ModelManifest["files"] = [];
  for (const f of manifest.files) {
    const entry = tree.find((e) => e.type === "file" && e.path === f.path);
    if (!entry) throw new Error(`${f.path}: not in ${manifest.repo} at ${sha}`);
    if (entry.lfs) {
      files.push({ path: f.path, sha256: entry.lfs.oid, bytes: entry.lfs.size });
      continue;
    }
    const res = await fetchImpl(
      `${manifest.primaryBase}/${manifest.repo}/resolve/${sha}/${f.path}`,
    );
    if (!res.ok || !res.body) throw new Error(`${f.path}: ${res.status}`);
    const hash = createHash("sha256");
    let bytes = 0;
    for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
      hash.update(chunk);
      bytes += chunk.length;
    }
    files.push({ path: f.path, sha256: hash.digest("hex"), bytes });
  }
  return { ...manifest, revision: sha, files };
}

if (import.meta.main) {
  const name = process.argv[2] ?? "siglip2";
  if (!Object.hasOwn(MANIFEST_FILES, name)) {
    throw new Error(
      `Unknown manifest "${name}"; use siglip2, clap, whisper, whisper-large-v3-turbo or moonshine-base.`,
    );
  }
  const path = new URL(MANIFEST_FILES[name as keyof typeof MANIFEST_FILES], import.meta.url);
  const pinned = await pin(JSON.parse(await readFile(path, "utf8")));
  for (const f of pinned.files) console.log(f.path, f.sha256, f.bytes);
  await writeFile(path, `${JSON.stringify(pinned, null, 2)}\n`);
}
