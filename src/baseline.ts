import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import { chmod, mkdir, rename, rm, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { namedFfmpeg, resolveFfmpegWithFallback } from "./media.ts";
import { cudaHost, cudaPiece } from "./cuda.ts";
import type { BaselineReadiness } from "./contract/baseline.ts";
import { type Download, pinnedDownload } from "./download.ts";
import { cleanup, cleanupInstalled, withDownloadLock } from "./resume.ts";
import { GroveIndexError } from "./errors.ts";
import {
  CLAP_MANIFEST,
  MODEL_MANIFEST,
  TEXT_MANIFEST,
  RERANKER_MANIFEST,
  type ModelManifest,
} from "./model-manifest.ts";
import { assertSupportedPlatform } from "./platform.ts";
import { modelFolder, setupModel, sha256File } from "./setup.ts";
import { unpackFile } from "./unpack.ts";
import {
  chosenSpeech,
  defaultSpeechModel,
  recordedSpeech,
  speechManifests,
  speechModel,
} from "./speech.ts";
import { playwrightInstaller } from "./web/setup.ts";
import { BASELINE_PIECES, BASELINE_TITLES, FFMPEG_RELEASE, ffmpegPathFor } from "./pieces.ts";

export { BASELINE_PIECES, BASELINE_TITLES, missingPiece } from "./pieces.ts";

export interface FfmpegBuild {
  /** Where the `.zip` or `.tar.xz` archive is, its sha256, and the binary's path in it. */
  url: string;
  archiveSha256: string;
  entry: string;
  /** sha256 and size of the unpacked binary. */
  sha256: string;
  bytes: number;
}

export interface BrowserBuild {
  /** Relative to `<modelsDir>/browsers`. */
  executable: string;
  /** sha256 and size of the executable, from the downloaded build; empty while not pinned. */
  sha256: string;
  bytes: number;
  /** Size of the whole unpacked build on disk, reported as the piece's size. */
  diskBytes?: number;
}

export interface BaselinePins {
  models: {
    siglip2: ModelManifest;
    text: ModelManifest;
    reranker: ModelManifest;
    clap: ModelManifest;
    speech?: ModelManifest[];
  };
  ffmpeg: { release: string; builds: Record<string, FfmpegBuild & { fallback?: FfmpegBuild }> };
  browser: { version: string; builds: Record<string, BrowserBuild> };
}

const BTBN = "https://github.com/BtbN/FFmpeg-Builds/releases/download/autobuild-2026-11-30-12-45";

// The headless shell's sha256 and size are filled from the downloaded build.
const BROWSER_WIN64: BrowserBuild = {
  executable: "chromium_headless_shell-1260/chrome-headless-shell-win64/chrome-headless-shell.exe",
  sha256: "d5bdc79c2460b0b3019e206886dee7a8ae7a42f89121d0bc0a26579642ecd5bc",
  bytes: 232057856,
  diskBytes: 339175159,
};

export const BASELINE_PINS: BaselinePins = {
  models: {
    siglip2: MODEL_MANIFEST,
    text: TEXT_MANIFEST,
    reranker: RERANKER_MANIFEST,
    clap: CLAP_MANIFEST,
  },
  ffmpeg: {
    release: FFMPEG_RELEASE,
    // ffmpeg.org links to the Linux and Windows builds. The macOS build is signed by its publisher.
    builds: {
      "linux-x64": {
        url: `${BTBN}/ffmpeg-n9.1-7-gb19b76de55-linux64-lgpl-9.1.tar.xz`,
        archiveSha256: "bf268ec74d429d326b1aabcce78012d463f383ada0a2d1c438f9343a753cb1d6",
        entry: "ffmpeg-n9.1-7-gb19b76de55-linux64-lgpl-9.1/bin/ffmpeg",
        sha256: "1d77103db4f2876f9016f76e2ed1a36e75655eefda8e8bcdf003898116b2e341",
        bytes: 145953296,
        fallback: {
          url: "https://ffmpeg.martin-riedl.de/download/linux/amd64/1795205506_9.1/ffmpeg.zip",
          archiveSha256: "707d4fa675932cc310e39e1506ac9224049786119689e345fed1c453a8a0896e",
          entry: "ffmpeg",
          sha256: "25b41f7a182aa9d84e25533f9f70ce659e2ce04d3141e047950af2a7e4b0abdb",
          bytes: 91892352,
        },
      },
      "linux-arm64": {
        url: `${BTBN}/ffmpeg-n9.1-7-gb19b76de55-linuxarm64-lgpl-9.1.tar.xz`,
        archiveSha256: "73e935cda863b75a3b6d7ff9e4ce69c6a07620de345f6bca4d4a1052ae011f34",
        entry: "ffmpeg-n9.1-7-gb19b76de55-linuxarm64-lgpl-9.1/bin/ffmpeg",
        sha256: "8e1d3e1433f87cd61afb4bc2c032031a8f229c79645c524eebffe1dfcf533b74",
        bytes: 121894384,
        fallback: {
          url: "https://ffmpeg.martin-riedl.de/download/linux/arm64/1795204341_9.1/ffmpeg.zip",
          archiveSha256: "e42242dd20b01cf9fe6cff1902b6e5e72be07c2b551d95abc8f332cdb0ff7d86",
          entry: "ffmpeg",
          sha256: "4bb126041ff5609dd3486fc2cf1d7f1f02b0b09918d44fc36a90a3a49ed4aa01",
          bytes: 60454184,
        },
      },
      "darwin-arm64": {
        url: "https://ffmpeg.martin-riedl.de/download/macos/arm64/1795207104_9.1/ffmpeg.zip",
        archiveSha256: "1f66e9a690a7f1c9e60b012379f8869c11818d1797f45b21dbb2f2564ba61ae1",
        entry: "ffmpeg",
        sha256: "bc18dd239c4e699e080f0d92d3707004a160da54e12f8d4946e4145080143d40",
        bytes: 66848272,
      },
      "win32-x64": {
        url: "https://github.com/GyanD/codexffmpeg/releases/download/9.1/ffmpeg-9.1-essentials_build.zip",
        archiveSha256: "b9bbbb3acece000cbeec994f856649354e52c773807841e78908374b24d658fd",
        entry: "ffmpeg-9.1-essentials_build/bin/ffmpeg.exe",
        sha256: "ed8f66cb877087a96f5bbb40a2944f0e764f2ad8870d5cb647360d912e62bc07",
        bytes: 110590976,
        fallback: {
          url: `${BTBN}/ffmpeg-n9.1-7-gb19b76de55-win64-lgpl-9.1.zip`,
          archiveSha256: "b6542fbb6d391bab3c52f77210e2403b3804b90241c3099f8497d8f4ca772536",
          entry: "ffmpeg-n9.1-7-gb19b76de55-win64-lgpl-9.1/bin/ffmpeg.exe",
          sha256: "4924d3c588793824472614caa2f081bdf59c76bcec7fd9f2943b5a70858f6722",
          bytes: 138398208,
        },
      },
    },
  },
  browser: {
    version: "161.0.8219.4",
    builds: {
      "linux-x64": {
        executable:
          "chromium_headless_shell-1260/chrome-headless-shell-linux64/chrome-headless-shell",
        sha256: "f97d08df3502f909fdcaec1d608ae12b3e0e9b461aa9414e6335a43aa1c764ad",
        bytes: 226835792,
        diskBytes: 304187483,
      },
      "linux-arm64": {
        executable:
          "chromium_headless_shell-1260/chrome-headless-shell-linux-arm64/chrome-headless-shell",
        sha256: "bbef7a14b8e220df7948bbb6679dce49d0471b578047e12dde729b6fdb2c5300",
        bytes: 210570640,
        diskBytes: 300806374,
      },
      "darwin-arm64": {
        executable:
          "chromium_headless_shell-1260/chrome-headless-shell-mac-arm64/chrome-headless-shell",
        sha256: "b2385885acf7cf1ce8623b8e47eb8512b148a5ba48faa821f2da0bbaad70fb3b",
        bytes: 184091072,
        diskBytes: 220507190,
      },
      "win32-x64": BROWSER_WIN64,
    },
  },
};

export type Platform = { platform: string; arch: string };

export interface BaselineReadinessOptions {
  /** Set false to omit optional NVIDIA support. */
  cuda?: boolean;
  ffmpeg?: string;
  platform?: Platform;
  /** The speech model to report instead of the recorded choice. */
  speech?: string;
  pins?: Partial<BaselinePins>;
}

export interface SetupBaselineOptions extends BaselineReadinessOptions {
  modelsDir: string;
  /** False installs FFmpeg and the browser alone. */
  localModels?: boolean;
  onProgress?: (message: string) => void;
  download?: Download;
  installBrowser?: (args: string[], env: NodeJS.ProcessEnv) => Promise<void>;
}

function resolvePins(pins?: Partial<BaselinePins>): BaselinePins {
  return { ...BASELINE_PINS, ...pins };
}

function platformKey(p: Platform = { platform: process.platform, arch: process.arch }): string {
  // Windows on Arm runs the x64 builds.
  return p.platform === "win32" && p.arch === "arm64" ? "win32-x64" : `${p.platform}-${p.arch}`;
}

export function installedFfmpegPath(
  modelsDir: string,
  platform?: Platform,
  pins: BaselinePins = BASELINE_PINS,
): string {
  return ffmpegPathFor(modelsDir, pins.ffmpeg.release, platform);
}

export function browserExecutable(
  modelsDir: string,
  platform?: Platform,
  pins: BaselinePins = BASELINE_PINS,
): string | undefined {
  const build = pins.browser.builds[platformKey(platform)];
  return build === undefined ? undefined : join(modelsDir, "browsers", build.executable);
}

async function sizeOf(path: string): Promise<number | undefined> {
  return stat(path).then(
    (s) => s.size,
    () => undefined,
  );
}

function manifestBytes(m: ModelManifest): number {
  return m.files.reduce((n, f) => n + f.bytes, 0);
}

/** The speech piece's manifests, and its title: the pinned ones, else the chosen model's. */
async function speechPin(
  modelsDir: string,
  pins: BaselinePins,
  override: string | undefined,
  select: (dir: string) => Promise<string>,
): Promise<{ manifests: ModelManifest[]; title: string }> {
  if (pins.models.speech !== undefined) {
    return { manifests: pins.models.speech, title: BASELINE_TITLES.speech };
  }
  const id = override ?? (await select(modelsDir));
  return { manifests: speechManifests(id), title: speechModel(id).title };
}

async function manifestPresent(dir: string, m: ModelManifest): Promise<boolean> {
  for (const f of m.files) if ((await sizeOf(join(dir, f.path))) !== f.bytes) return false;
  return true;
}

async function speechPresent(modelsDir: string, manifests: ModelManifest[]): Promise<boolean> {
  for (const m of manifests) {
    if (!(await manifestPresent(modelFolder(modelsDir, m), m))) return false;
  }
  return true;
}

/** Earlier setups installed Parakeet without recording it. Keep using it until setup installs Nano. */
export async function runtimeSpeech(modelsDir: string): Promise<string> {
  const recorded = await recordedSpeech(modelsDir);
  if (recorded) return recorded;
  const previous = "parakeet-tdt-0.6b-v3";
  return (await speechPresent(modelsDir, speechManifests(previous))) &&
    !(await speechPresent(modelsDir, speechManifests(defaultSpeechModel)))
    ? previous
    : defaultSpeechModel;
}

export async function baselineReadiness(
  modelsDir: string,
  options: BaselineReadinessOptions = {},
): Promise<BaselineReadiness> {
  const pins = resolvePins(options.pins);
  const key = platformKey(options.platform);
  const pieces = {} as BaselineReadiness["pieces"];
  const hf = ["huggingface.co", "github.com"];
  for (const name of ["siglip2", "text", "reranker", "clap"] as const) {
    const m = pins.models[name];
    const dir = modelFolder(modelsDir, m);
    pieces[name] = {
      installed: await manifestPresent(dir, m),
      version: m.revision,
      bytes: manifestBytes(m),
      title: BASELINE_TITLES[name],
      hosts: hf,
      path: dir,
    };
  }
  const speech = await speechPin(modelsDir, pins, options.speech, runtimeSpeech);
  const first = speech.manifests[0] as ModelManifest;
  pieces.speech = {
    installed: await speechPresent(modelsDir, speech.manifests),
    version: first.revision,
    bytes: speech.manifests.reduce((n, m) => n + manifestBytes(m), 0),
    title: speech.title,
    hosts: hf,
    path: modelFolder(modelsDir, first),
  };
  const builds = ffmpegBuilds(pins, key);
  const pinnedPath = installedFfmpegPath(modelsDir, options.platform, pins);
  const override = namedFfmpeg(options);
  const named = override?.executable && override.path !== pinnedPath ? override.path : undefined;
  const ffPath = named ?? pinnedPath;
  const bytes = await sizeOf(ffPath);
  const installedBuild = builds.find((build) => build.bytes === bytes);
  pieces.ffmpeg = {
    installed: named !== undefined || installedBuild !== undefined,
    version: named ? "not pinned" : pins.ffmpeg.release,
    bytes: (named ? bytes : (installedBuild ?? builds[0])?.bytes) ?? 0,
    title: BASELINE_TITLES.ffmpeg,
    hosts: named ? [] : [...new Set(builds.flatMap((build) => downloadHosts(build.url)))],
    path: ffPath,
  };
  const br = pins.browser.builds[key];
  const brPath = join(modelsDir, "browsers");
  pieces.browser = {
    installed:
      br !== undefined &&
      br.sha256 !== "" &&
      (await sizeOf(join(modelsDir, "browsers", br.executable))) === br.bytes,
    version: pins.browser.version,
    bytes: br?.diskBytes ?? br?.bytes ?? 0,
    title: BASELINE_TITLES.browser,
    hosts: [
      "cdn.playwright.dev",
      "storage.googleapis.com",
      "playwright.download.prss.microsoft.com",
    ],
    path: brPath,
  };
  if (options.cuda !== false && platformKey(options.platform ?? cudaHost) === "linux-x64") {
    const cuda = await cudaPiece(modelsDir);
    if (cuda) pieces.cuda = cuda;
  }
  const installed = BASELINE_PIECES.every((n) => pieces[n].installed);
  const ready = installed && resolveFfmpegWithFallback(options, pinnedPath) !== null;
  return { ready, pieces };
}

function downloadHosts(url: string): string[] {
  const { hostname } = new URL(url);
  return hostname === "github.com"
    ? [hostname, "release-assets.githubusercontent.com"]
    : [hostname];
}

export function ffmpegBuilds(pins: BaselinePins, key: string): FfmpegBuild[] {
  const primary = pins.ffmpeg.builds[key];
  if (!primary) return [];
  return primary.fallback ? [primary, primary.fallback] : [primary];
}

/** Installs the pinned FFmpeg, unless it is there. */
export async function setupFfmpeg(
  modelsDir: string,
  pins: BaselinePins,
  download: Download,
  platform: Platform | undefined,
) {
  const key = platformKey(platform);
  const builds = ffmpegBuilds(pins, key);
  if (builds.length === 0) {
    throw new GroveIndexError(
      "platform_unsupported",
      `The ffmpeg piece has no pinned build for ${key}.`,
      { details: { piece: "ffmpeg", platform: key } },
    );
  }
  const target = installedFfmpegPath(modelsDir, platform, pins);
  async function installed() {
    const current = await sha256File(target);
    return builds.some((build) => build.sha256 === current);
  }
  async function cleanupArchives() {
    for (const build of builds) {
      const archive = join(dirname(target), build.url.split("/").at(-1)!);
      await cleanupInstalled(modelsDir, archive);
    }
  }
  if (await installed()) {
    await cleanupInstalled(modelsDir, target);
    return cleanupArchives();
  }
  await withDownloadLock(modelsDir, target, async () => {
    if (!(await installed())) await ensureFfmpeg();
    await cleanup(target);
    await cleanupArchives();
  });
  async function ensureFfmpeg() {
    for (const build of builds) {
      try {
        await installFfmpeg(target, pins.ffmpeg.release, build, download);
        return;
      } catch (error) {
        if (!(error instanceof GroveIndexError && error.code === "download_failed")) throw error;
        if (key === "darwin-arm64") {
          throw new GroveIndexError(error.code, error.message, {
            details: error.details,
            cause: error,
            hint: 'Install your own FFmpeg (for example, brew install ffmpeg), then run gidx setup --ffmpeg "$(command -v ffmpeg)".',
          });
        }
        if (build === builds.at(-1)) throw error;
      }
    }
  }
}

async function installFfmpeg(
  target: string,
  release: string,
  build: FfmpegBuild,
  download: Download,
) {
  const rel = `ffmpeg/${release}/${build.url.split("/").at(-1)}`;
  const archive = await download({
    urls: [build.url],
    version: release,
    sha256: build.archiveSha256,
    path: rel,
  });
  const temp = `${target}.${process.pid}.${Date.now()}.part`;
  const hash = createHash("sha256");
  try {
    await pipeline(
      unpackFile(archive, build.entry),
      new Transform({
        transform(chunk: Buffer, _enc, done) {
          hash.update(chunk);
          done(null, chunk);
        },
      }),
      createWriteStream(temp),
    );
    const actual = hash.digest("hex");
    if (actual !== build.sha256) {
      throw new GroveIndexError(
        "hash_mismatch",
        `The unpacked ffmpeg does not match its pinned hash (expected ${build.sha256}, got ${actual}).`,
        { details: { piece: "ffmpeg", path: rel, expected: build.sha256, actual } },
      );
    }
    await chmod(temp, 0o755);
    await mkdir(dirname(target), { recursive: true });
    await rename(temp, target);
  } catch (error) {
    await rm(temp, { force: true });
    throw error;
  }
  await rm(archive, { force: true });
}

async function setupBrowser(
  modelsDir: string,
  pins: BaselinePins,
  platform: Platform | undefined,
  install: (args: string[], env: NodeJS.ProcessEnv) => Promise<void>,
) {
  const key = platformKey(platform);
  const build = pins.browser.builds[key];
  if (build === undefined || build.sha256 === "") {
    throw new GroveIndexError(
      "model_unpinned",
      "The browser piece's Chromium headless shell hash is not pinned; refusing to install an unverified browser.",
      { details: { piece: "browser", platform: key } },
    );
  }
  const executable = join(modelsDir, "browsers", build.executable);
  if ((await sha256File(executable)) === build.sha256) return;
  await install(["install", "chromium-headless-shell"], {
    PLAYWRIGHT_BROWSERS_PATH: join(modelsDir, "browsers"),
  });
  const actual = await sha256File(executable);
  if (actual !== build.sha256) {
    throw new GroveIndexError(
      "hash_mismatch",
      `The installed browser does not match its pinned hash (expected ${build.sha256}, got ${actual ?? "no file"}).`,
      { details: { piece: "browser", path: executable, expected: build.sha256, actual } },
    );
  }
}

export async function setupBaseline(options: SetupBaselineOptions): Promise<BaselineReadiness> {
  assertSupportedPlatform(options.platform);
  const { modelsDir } = options;
  const pins = resolvePins(options.pins);
  const override = namedFfmpeg(options);
  const pinned = installedFfmpegPath(modelsDir, options.platform, pins);
  const named = override?.path === pinned ? undefined : override;
  if (named && !named.executable) {
    throw new GroveIndexError(
      "invalid_input",
      `${named.source} names a missing or unusable FFmpeg executable: ${named.path}`,
      { hint: `Set ${named.source} to an executable FFmpeg or remove the override.` },
    );
  }
  const say = options.onProgress ?? (() => {});
  const download = options.download ?? pinnedDownload(modelsDir);
  const speech = await speechPin(modelsDir, pins, options.speech, chosenSpeech);
  const models: [string, string, ModelManifest[]][] = [
    ["siglip2", BASELINE_TITLES.siglip2, [pins.models.siglip2]],
    ["text", BASELINE_TITLES.text, [pins.models.text]],
    ["reranker", BASELINE_TITLES.reranker, [pins.models.reranker]],
    ["clap", BASELINE_TITLES.clap, [pins.models.clap]],
    ["speech", speech.title, speech.manifests],
  ];
  for (const [name, title, manifests] of options.localModels === false ? [] : models) {
    say(`${name}: ${title}`);
    for (const manifest of manifests) {
      await setupModel({
        modelsDir,
        manifest,
        download,
        onProgress: (m) => say(`${name}: ${m}`),
        ...(options.platform === undefined ? {} : { platform: options.platform }),
      });
    }
  }
  say(`ffmpeg: ${named?.path ?? BASELINE_TITLES.ffmpeg}`);
  if (named === undefined) await setupFfmpeg(modelsDir, pins, download, options.platform);
  say(`browser: ${BASELINE_TITLES.browser}`);
  await setupBrowser(
    modelsDir,
    pins,
    options.platform,
    options.installBrowser ?? playwrightInstaller((m) => say(`browser: ${m}`)),
  );
  const baseline = await baselineReadiness(modelsDir, { ...options, cuda: false });
  if (
    options.localModels !== false &&
    options.cuda !== false &&
    platformKey(options.platform ?? cudaHost) === "linux-x64"
  ) {
    const cuda = await cudaPiece(modelsDir, say);
    if (cuda) baseline.pieces.cuda = cuda;
  }
  return baseline;
}
