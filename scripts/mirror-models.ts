/**
 * Compares pinned models and FFmpeg with their mirrors in this repository’s releases,
 * and exits 1 when a file is missing or differs. With `--publish` it first uploads what is missing,
 * downloaded from the primary host and checked against its pinned hash.
 * FFmpeg publication requires a reviewed corresponding source pin per binary archive.
 * Usage: node scripts/mirror-models.ts [--publish]
 */
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { BASELINE_PINS } from "../src/baseline.ts";
import { type PinnedDownload, pinnedDownload } from "../src/download.ts";
import {
  CLAP_MANIFEST,
  MODEL_MANIFEST,
  type ModelFile,
  type ModelManifest,
  mirrorUrl,
  primaryUrl,
  RERANKER_MANIFEST,
  TEXT_MANIFEST,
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
function released(tag: string): { assets: Asset[]; body: string | null } | undefined {
  try {
    return JSON.parse(gh("api", `repos/${REPO}/releases/tags/${tag}`));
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
  await upload(
    tag,
    files.map((file) => ({
      urls: [primaryUrl(manifest, manifest.primaryBase as string, file)],
      version: manifest.revision,
      sha256: file.sha256,
      path: assetName(file),
    })),
  );
}

async function upload(tag: string, files: PinnedDownload[]) {
  const dir = await mkdtemp(join(tmpdir(), "mirror-"));
  try {
    const download = pinnedDownload(dir);
    for (const file of files) {
      const path = await download(file);
      gh("release", "upload", tag, path, "--repo", REPO);
      await rm(path);
      console.log(`${tag}: uploaded ${file.path}`);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const ffmpeg = BASELINE_PINS.ffmpeg;
const ffmpegTag = basename(ffmpeg.mirrorBase!);
const notes = readFileSync(new URL("./ffmpeg-release.md", import.meta.url), "utf8").trim();

// Key by binary archive hash so changing a build invalidates its source approval.
// Only pin a package after checking the build scripts, patches, dependency sources,
// notices and offline rebuild against that archive.
type Sources = ReadonlyMap<string, { url: string; sha256: string }>;
const reviewedSources: Sources = new Map();

function createRelease(tag: string, body: string) {
  gh(
    "release",
    "create",
    tag,
    "--repo",
    REPO,
    "--latest=false",
    "--title",
    `FFmpeg ${ffmpeg.release}`,
    "-n",
    body,
  );
}

export function compareFfmpeg(release: ReturnType<typeof released>, sources = reviewedSources) {
  const assets = new Map(release?.assets.map((asset) => [asset.name, asset]));
  const missing: PinnedDownload[] = [];
  const missingSources: PinnedDownload[] = [];
  const problems: string[] = [];
  if (!release?.body?.replaceAll("\r\n", "\n").includes(notes))
    problems.push("missing scripts/ffmpeg-release.md notices");
  for (const [platform, build] of Object.entries(ffmpeg.builds)) {
    const source = `source-${platform}.tar.xz`;
    const pin = sources.get(build.archiveSha256);
    const asset = assets.get(source);
    if (!pin) problems.push(`no reviewed corresponding source for ${basename(build.url)}`);
    else if (!asset)
      missingSources.push({
        path: source,
        urls: [pin.url],
        sha256: pin.sha256,
        version: build.archiveSha256,
      });
    else if (!asset.size || asset.digest !== `sha256:${pin.sha256}`)
      problems.push(`${source} is empty or differs from its pin`);
    const path = basename(build.url);
    const archive = assets.get(path);
    if (!archive)
      missing.push({
        path,
        urls: [build.url],
        sha256: build.archiveSha256,
        version: ffmpeg.release,
      });
    else if (archive.digest !== `sha256:${build.archiveSha256}`)
      problems.push(`${path} differs from its pin`);
  }
  return { missing, missingSources, problems };
}

export async function checkFfmpeg(
  publishMissing: boolean,
  read = released,
  write = upload,
  sources = reviewedSources,
  create = createRelease,
) {
  let release = read(ffmpegTag);
  if (
    publishMissing &&
    !release &&
    Object.values(ffmpeg.builds).every((build) => sources.has(build.archiveSha256))
  ) {
    create(ffmpegTag, notes);
    release = read(ffmpegTag);
  }
  let result = compareFfmpeg(release, sources);
  if (publishMissing && !result.problems.length && result.missingSources.length) {
    await write(ffmpegTag, result.missingSources);
    result = compareFfmpeg(read(ffmpegTag), sources);
  }
  if (
    publishMissing &&
    !result.problems.length &&
    !result.missingSources.length &&
    result.missing.length
  ) {
    await write(ffmpegTag, result.missing);
    result = compareFfmpeg(read(ffmpegTag), sources);
  }
  return [
    ...result.problems,
    ...[...result.missingSources, ...result.missing].map((file) => `${file.path} is missing`),
  ].map((problem) => `${ffmpegTag}: ${problem}`);
}

if (import.meta.main) {
  const problems: string[] = [];
  for (const manifest of [MODEL_MANIFEST, TEXT_MANIFEST, RERANKER_MANIFEST, CLAP_MANIFEST]) {
    if (manifest.mirrorBase === undefined) {
      console.log(`${manifest.id}: no mirror`);
      continue;
    }
    const tag = basename(manifest.mirrorBase);
    let { missing, different } = compareMirror(manifest, released(tag)?.assets ?? []);
    if (process.argv.includes("--publish") && missing.length > 0) {
      await publish(manifest, tag, missing);
      ({ missing, different } = compareMirror(manifest, released(tag)?.assets ?? []));
    }
    for (const file of missing) problems.push(`${tag}: ${file.path} is missing`);
    // Published versions still read the old files, so they are never replaced.
    for (const file of different)
      problems.push(`${tag}: ${file.path} differs from the manifest; give it a new mirrorBase`);
    if (missing.length + different.length === 0) console.log(`${tag}: complete`);
  }
  problems.push(...(await checkFfmpeg(process.argv.includes("--publish"))));
  for (const problem of problems) console.error(problem);
  if (problems.length > 0) process.exitCode = 1;
}
