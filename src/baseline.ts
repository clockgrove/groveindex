import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { chmod, mkdir, rename, rm, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createGunzip } from "node:zlib";
import { resolveFfmpeg } from "./media.ts";
import { inServer } from "./sandbox.ts";
import type { BaselinePiece, BaselinePieceName, BaselineReadiness } from "./contract.ts";
import { type Download, pinnedDownload } from "./download.ts";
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
import { chosenSpeech, speechManifests, speechModel } from "./speech.ts";
import { playwrightInstaller } from "./web/setup.ts";
import { BASELINE_PIECES, BASELINE_TITLES, FFMPEG_RELEASE, ffmpegPathFor } from "./pieces.ts";

export { BASELINE_PIECES, BASELINE_TITLES, missingPiece } from "./pieces.ts";

export interface FfmpegBuild {
  /** sha256 and size of the downloaded .gz. */
  gzSha256: string;
  gzBytes: number;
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
  ffmpeg: { release: string; base: string; builds: Record<string, FfmpegBuild> };
  browser: { version: string; builds: Record<string, BrowserBuild> };
}

const FFMPEG_WIN64: FfmpegBuild = {
  gzSha256: "8883a3dffbd0a16cf4ef95206ea05283f78908dbfb118f73c83f4951dcc06d77",
  gzBytes: 29581307,
  sha256: "04e1307997530f9cf2fe35cba2ca7e8875ca91da02f89d6c7243df819c94ad00",
  bytes: 82797568,
};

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
    base: "https://github.com/eugeneware/ffmpeg-static/releases/download/b6.1.1",
    builds: {
      "linux-x64": {
        gzSha256: "bfe8a8fc511530457b528c48d77b5737527b504a3797a9bc4866aeca69c2dffa",
        gzBytes: 29354986,
        sha256: "e7e7fb30477f717e6f55f9180a70386c62677ef8a4d4d1a5d948f4098aa3eb99",
        bytes: 79826272,
      },
      "linux-arm64": {
        gzSha256: "754a678672298bc68156adff58aa7385a592c2b30b1d0ae8750c45c915c4bac0",
        gzBytes: 25568691,
        sha256: "6bb182d0d75d23028db82e9e4f723ca69b853d055698486e6984ddb2c06fb8ce",
        bytes: 51134160,
      },
      "darwin-arm64": {
        gzSha256: "8923876afa8db5585022d7860ec7e589af192f441c56793971276d450ed3bbfa",
        gzBytes: 19246198,
        sha256: "a90e3db6a3fd35f6074b013f948b1aa45b31c6375489d39e572bea3f18336584",
        bytes: 45568216,
      },
      "win32-x64": FFMPEG_WIN64,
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

type Platform = { platform: string; arch: string };

export interface BaselineReadinessOptions {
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
): Promise<{ manifests: ModelManifest[]; title: string }> {
  if (pins.models.speech !== undefined) {
    return { manifests: pins.models.speech, title: BASELINE_TITLES.speech };
  }
  const id = override ?? (await chosenSpeech(modelsDir));
  return { manifests: speechManifests(id), title: speechModel(id).title };
}

async function manifestPresent(dir: string, m: ModelManifest): Promise<boolean> {
  for (const f of m.files) if ((await sizeOf(join(dir, f.path))) !== f.bytes) return false;
  return true;
}

export async function baselineReadiness(
  modelsDir: string,
  options: BaselineReadinessOptions = {},
): Promise<BaselineReadiness> {
  const pins = resolvePins(options.pins);
  const key = platformKey(options.platform);
  const pieces = {} as Record<BaselinePieceName, BaselinePiece>;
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
  const speech = await speechPin(modelsDir, pins, options.speech);
  const first = speech.manifests[0] as ModelManifest;
  let speechInstalled = true;
  for (const m of speech.manifests) {
    if (!(await manifestPresent(modelFolder(modelsDir, m), m))) speechInstalled = false;
  }
  pieces.speech = {
    installed: speechInstalled,
    version: first.revision,
    bytes: speech.manifests.reduce((n, m) => n + manifestBytes(m), 0),
    title: speech.title,
    hosts: hf,
    path: modelFolder(modelsDir, first),
  };
  const ff = pins.ffmpeg.builds[key];
  const pinnedPath = installedFfmpegPath(modelsDir, options.platform, pins);
  const named = namedFfmpeg(options, pinnedPath);
  const ffPath = named ?? pinnedPath;
  pieces.ffmpeg = {
    installed: named !== undefined || (ff !== undefined && (await sizeOf(ffPath)) === ff.bytes),
    version: named ? "not pinned" : pins.ffmpeg.release,
    bytes: (named ? await sizeOf(ffPath) : ff?.bytes) ?? 0,
    title: BASELINE_TITLES.ffmpeg,
    hosts: named ? [] : ["github.com", "release-assets.githubusercontent.com"],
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
  const installed = BASELINE_PIECES.every((n) => pieces[n].installed);
  const ready =
    installed &&
    (!inServer() ||
      resolveFfmpeg({
        modelsDir,
        ...(options.ffmpeg !== undefined && { ffmpeg: options.ffmpeg }),
      }) !== null);
  return { ready, pieces };
}

/** The FFmpeg the caller or GROVEINDEX_FFMPEG names, when it is there and is not the pinned build at `pinned`. */
function namedFfmpeg(options: BaselineReadinessOptions, pinned: string): string | undefined {
  const named = options.ffmpeg ?? process.env.GROVEINDEX_FFMPEG;
  if (!named || named === pinned) return undefined;
  return resolveFfmpeg({ ffmpeg: named }) ?? undefined;
}

async function setupFfmpeg(
  modelsDir: string,
  pins: BaselinePins,
  download: Download,
  platform: Platform | undefined,
) {
  const key = platformKey(platform);
  const build = pins.ffmpeg.builds[key];
  if (build === undefined) {
    throw new GroveIndexError(
      "platform_unsupported",
      `The ffmpeg piece has no pinned build for ${key}.`,
      { details: { piece: "ffmpeg", platform: key } },
    );
  }
  const target = installedFfmpegPath(modelsDir, platform, pins);
  if ((await sha256File(target)) === build.sha256) return;
  const rel = `ffmpeg/${pins.ffmpeg.release}/ffmpeg-${key}.gz`;
  const gz = await download({
    urls: [`${pins.ffmpeg.base}/ffmpeg-${key}.gz`],
    version: pins.ffmpeg.release,
    sha256: build.gzSha256,
    path: rel,
  });
  const temp = `${target}.${process.pid}.${Date.now()}.part`;
  const hash = createHash("sha256");
  try {
    await pipeline(
      createReadStream(gz),
      createGunzip(),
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
  await rm(gz, { force: true });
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
  const say = options.onProgress ?? (() => {});
  const download = options.download ?? pinnedDownload(modelsDir);
  const speech = await speechPin(modelsDir, pins, options.speech);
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
  const named = namedFfmpeg(options, installedFfmpegPath(modelsDir, options.platform, pins));
  say(`ffmpeg: ${named ?? BASELINE_TITLES.ffmpeg}`);
  if (named === undefined) await setupFfmpeg(modelsDir, pins, download, options.platform);
  say(`browser: ${BASELINE_TITLES.browser}`);
  await setupBrowser(
    modelsDir,
    pins,
    options.platform,
    options.installBrowser ?? playwrightInstaller((m) => say(`browser: ${m}`)),
  );
  return baselineReadiness(modelsDir, options);
}
