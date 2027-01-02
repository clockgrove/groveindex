import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { join } from "node:path";
import { type Download, type PinnedDownload, pinnedDownload } from "./download.ts";
import { cleanup, withDownloadLock } from "./resume.ts";
import { GroveIndexError } from "./errors.ts";
import { assertSupportedPlatform } from "./platform.ts";
import { prepareCuda } from "./device.ts";
import {
  GTE_RERANKER_MANIFEST,
  providerManifest,
  MODEL_MANIFEST,
  fileUrls,
  isPinned,
  type ModelManifest,
} from "./model-manifest.ts";

export type { Download, PinnedDownload };

export interface SetupOptions {
  /** `<stateDir>/models`. */
  modelsDir: string;
  /** Tests point these at loopback servers; the defaults are the manifest's fixed hosts. */
  manifest?: ModelManifest;
  onProgress?: (message: string) => void;
  /** Fetches one pinned file; defaults to GroveIndex's own `pinnedDownload(modelsDir)`. */
  download?: Download;
  /** Defaults to the running process; tests pass another. */
  platform?: { platform: string; arch: string };
}

export function modelFolder(modelsDir: string, manifest: ModelManifest = MODEL_MANIFEST): string {
  return join(modelsDir, manifest.id);
}

export async function sha256File(path: string): Promise<string | undefined> {
  try {
    // Streamed: a model file can pass 2 GiB, more than one read or one hash update takes.
    const hash = createHash("sha256");
    for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
    return hash.digest("hex");
  } catch {
    return undefined;
  }
}

async function forSetup(modelsDir: string, manifest: ModelManifest) {
  if (manifest.id !== GTE_RERANKER_MANIFEST.id) return manifest;
  const cuda = (await prepareCuda(modelsDir))?.available;
  return providerManifest(manifest, cuda ? "cuda" : "cpu");
}

/** True when every manifest file is present with its pinned hash. */
export async function modelIsInstalled(
  modelsDir: string,
  manifest: ModelManifest = MODEL_MANIFEST,
): Promise<boolean> {
  const dir = modelFolder(modelsDir, manifest);
  for (const f of (await forSetup(modelsDir, manifest)).files) {
    if ((await sha256File(join(dir, f.path))) !== f.sha256) return false;
  }
  return true;
}

/**
 * Every model file in `<modelsDir>/<id>`, each missing one fetched through `options.download`, pinned to the manifest's revision and sha256: the Hugging Face host first,
 * then the fixed mirror.
 */
export async function setupModel(options: SetupOptions): Promise<{ dir: string }> {
  assertSupportedPlatform(options.platform);
  const manifest = await forSetup(options.modelsDir, options.manifest ?? MODEL_MANIFEST);
  return installManifest(options, manifest);
}

/** Install this exact file set, even when setup is running on a different device. */
export async function installManifest(options: SetupOptions, manifest: ModelManifest) {
  const download = options.download ?? pinnedDownload(options.modelsDir);
  const say = options.onProgress ?? (() => {});
  if (!isPinned(manifest)) {
    throw new GroveIndexError(
      "model_unpinned",
      "The model manifest has no pinned commit or sha256 values; refusing to download unverified weights.",
      {
        hint: "Run `node scripts/pin-model.ts` in GroveIndex where Hugging Face is reachable.",
      },
    );
  }
  const final = modelFolder(options.modelsDir, manifest);
  for (const file of manifest.files) {
    const target = join(final, file.path);
    if ((await sha256File(target)) === file.sha256) {
      await withDownloadLock(options.modelsDir, target, () => cleanup(target));
      continue;
    }
    say(file.path);
    await download({
      urls: fileUrls(manifest, file),
      version: manifest.revision,
      sha256: file.sha256,
      path: `${manifest.id}/${file.path}`,
    });
  }
  return { dir: final };
}

export async function exists(path: string): Promise<boolean> {
  return stat(path).then(
    () => true,
    () => false,
  );
}

/** `setupModel` for each manifest in turn: exactly those manifests' files, no others. */
export async function setupModels(
  options: Omit<SetupOptions, "manifest"> & { manifests: ModelManifest[] },
): Promise<{ dirs: string[] }> {
  const { manifests, ...each } = options;
  const dirs: string[] = [];
  for (const manifest of manifests) dirs.push((await setupModel({ ...each, manifest })).dir);
  return { dirs };
}
