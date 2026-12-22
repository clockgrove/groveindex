/**
 * Compares the pinned model manifests with their mirror, this repository's `models-<id>` releases,
 * and exits 1 when a file is missing or differs. With `--publish` it first uploads what is missing,
 * downloaded from the primary host and checked against its pinned hash.
 * Usage: node scripts/mirror-models.ts [--publish]
 */
import { spawnSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { pinnedDownload } from "../src/download.ts";
import {
  CLAP_MANIFEST,
  MODEL_MANIFEST,
  type ModelFile,
  type ModelManifest,
  mirrorUrl,
  PARAKEET_MANIFEST,
  primaryUrl,
  RERANKER_MANIFEST,
  SILERO_VAD_MANIFEST,
  TEXT_MANIFEST,
  WHISPER_MANIFEST,
} from "../src/model-manifest.ts";

const REPO = "clockgrove/groveindex";

export interface Asset {
  name: string;
  size: number;
  /** `sha256:<hex>` */
  digest: string | null;
}

const assetName = (file: ModelFile) => basename(mirrorUrl("", file));

/** The manifest's files the release lacks, and those it holds with other content. */
export function compareMirror(manifest: ModelManifest, assets: Asset[]) {
  const held = new Map(assets.map((asset) => [asset.name, asset]));
  const missing: ModelFile[] = [];
  const different: ModelFile[] = [];
  for (const file of manifest.files) {
    const asset = held.get(assetName(file));
    if (!asset) missing.push(file);
    else if (asset.size !== file.bytes || asset.digest !== `sha256:${file.sha256}`)
      different.push(file);
  }
  return { missing, different };
}

function gh(...args: string[]): string {
  const { status, stdout, stderr } = spawnSync("gh", args, { encoding: "utf8" });
  if (status !== 0) throw new Error(stderr.trim());
  return stdout;
}

/** The release's assets; undefined when there is no such release. */
function released(tag: string): Asset[] | undefined {
  try {
    return JSON.parse(gh("api", `repos/${REPO}/releases/tags/${tag}`)).assets;
  } catch (error) {
    if (/HTTP 404/.test(String(error))) return undefined;
    throw error;
  }
}

async function publish(manifest: ModelManifest, tag: string, files: ModelFile[]) {
  const source = `${manifest.primaryBase}/${manifest.repo}`;
  if (released(tag) === undefined) {
    const notes = `Mirror of the pinned ${manifest.id} files GroveIndex's setup downloads when the primary host (huggingface.co) fails. Each file's sha256 is pinned in GroveIndex's model manifest and checked before use; a path's \`/\` is written as \`__\`.\n\nSource and licence: ${source} at revision ${manifest.revision}. README.md lists each model's licence and attribution.`;
    const title = `Model mirror: ${manifest.id}`;
    // Never the repository's latest release, which is GroveIndex's own.
    gh("release", "create", tag, "--repo", REPO, "--latest=false", "--title", title, "-n", notes);
  }
  const dir = await mkdtemp(join(tmpdir(), "mirror-"));
  try {
    const download = pinnedDownload(dir);
    for (const file of files) {
      const path = await download({
        urls: [primaryUrl(manifest, manifest.primaryBase, file)],
        version: manifest.revision,
        sha256: file.sha256,
        path: assetName(file),
      });
      gh("release", "upload", tag, path, "--repo", REPO);
      await rm(path);
      console.log(`${tag}: uploaded ${assetName(file)}`);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  const problems: string[] = [];
  for (const manifest of [
    MODEL_MANIFEST,
    TEXT_MANIFEST,
    RERANKER_MANIFEST,
    CLAP_MANIFEST,
    WHISPER_MANIFEST,
    PARAKEET_MANIFEST,
    SILERO_VAD_MANIFEST,
  ]) {
    if (manifest.mirrorBase === undefined) {
      console.log(`${manifest.id}: no mirror`);
      continue;
    }
    const tag = basename(manifest.mirrorBase);
    let { missing, different } = compareMirror(manifest, released(tag) ?? []);
    if (process.argv.includes("--publish") && missing.length > 0) {
      await publish(manifest, tag, missing);
      ({ missing, different } = compareMirror(manifest, released(tag) ?? []));
    }
    for (const file of missing) problems.push(`${tag}: ${file.path} is missing`);
    // Published versions still read the old files, so they are never replaced.
    for (const file of different)
      problems.push(`${tag}: ${file.path} differs from the manifest; give it a new mirrorBase`);
    if (missing.length + different.length === 0) console.log(`${tag}: complete`);
  }
  for (const problem of problems) console.error(problem);
  if (problems.length > 0) process.exitCode = 1;
}
