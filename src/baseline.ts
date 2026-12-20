import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { chmod, mkdir, readFile, rename, rm, stat } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createGunzip } from "node:zlib";
import type { BaselinePiece, BaselinePieceName, BaselineReadiness } from "./contract.ts";
import { type Download, pinnedDownload } from "./download.ts";
import { GroveIndexError } from "./errors.ts";
import {
  CLAP_MANIFEST,
  MODEL_MANIFEST,
  type ModelManifest,
  WHISPER_MANIFEST,
} from "./model-manifest.ts";
import { assertSupportedPlatform } from "./platform.ts";
import { modelFolder, setupModel, sha256File } from "./setup.ts";
import { chooseSpeech, DEFAULT_SPEECH_MODEL, speechManifest } from "./speech.ts";
import { playwrightInstaller } from "./web/setup.ts";

export const BASELINE_PIECES: BaselinePieceName[] = [
  "siglip2",
  "clap",
  "whisper",
  "ocr",
  "ffmpeg",
  "browser",
];

export const BASELINE_TITLES: Record<BaselinePieceName, string> = {
  siglip2: "SigLIP 2 image and text model",
  clap: "CLAP audio and text model",
  whisper: "Whisper large-v3-turbo speech model",
  ocr: "OCR engine with English data",
  ffmpeg: "FFmpeg build",
  browser: "Chromium headless shell for web pages",
};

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
  /** Filled from the downloaded build; empty while not pinned. */
  sha256: string;
  bytes: number;
}

export interface BaselinePins {
  models: { siglip2: ModelManifest; clap: ModelManifest; whisper: ModelManifest };
  ocr: {
    engineVersion: string;
    commit: string;
    url: string;
    sha256: string;
    bytes: number;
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

const OCR_COMMIT = "e12c65a915945e4c28e237a9b52bc4a8f39a0cec";

// The headless shell's sha256 and size are filled from the downloaded build.
const BROWSER_WIN64: BrowserBuild = {
  executable: "chromium_headless_shell-1260/chrome-headless-shell-win64/chrome-headless-shell.exe",
  sha256: "",
  bytes: 0,
};

export const BASELINE_PINS: BaselinePins = {
  models: {
    siglip2: MODEL_MANIFEST,
    clap: CLAP_MANIFEST,
    whisper: speechManifest(DEFAULT_SPEECH_MODEL),
  },
  ocr: {
    engineVersion: "2.26.0",
    commit: OCR_COMMIT,
    url: `https://raw.githubusercontent.com/tesseract-ocr/tessdata_best/${OCR_COMMIT}/eng.traineddata`,
    sha256: "8280aed0782fe27257a68ea10fe7ef324ca0f8d85bd2fd145d1c2b560bcb66ba",
    bytes: 15400601,
  },
  ffmpeg: {
    release: "b6.1.1",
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
        sha256: "",
        bytes: 0,
      },
      "linux-arm64": {
        executable:
          "chromium_headless_shell-1260/chrome-headless-shell-linux-arm64/chrome-headless-shell",
        sha256: "",
        bytes: 0,
      },
      "darwin-arm64": {
        executable:
          "chromium_headless_shell-1260/chrome-headless-shell-mac-arm64/chrome-headless-shell",
        sha256: "",
        bytes: 0,
      },
      "win32-x64": BROWSER_WIN64,
    },
  },
};

type Platform = { platform: string; arch: string };

export interface BaselineReadinessOptions {
  platform?: Platform;
  pins?: Partial<BaselinePins>;
}

export interface SetupBaselineOptions extends BaselineReadinessOptions {
  modelsDir: string;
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

export function tessdataDir(modelsDir: string, pins: BaselinePins = BASELINE_PINS): string {
  return join(modelsDir, "tessdata", pins.ocr.commit);
}

export function installedFfmpegPath(
  modelsDir: string,
  platform?: Platform,
  pins: BaselinePins = BASELINE_PINS,
): string {
  const win = (platform ?? { platform: process.platform }).platform === "win32";
  return join(modelsDir, "ffmpeg", pins.ffmpeg.release, win ? "ffmpeg.exe" : "ffmpeg");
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

async function manifestPresent(dir: string, m: ModelManifest): Promise<boolean> {
  for (const f of m.files) if ((await sizeOf(join(dir, f.path))) !== f.bytes) return false;
  return true;
}

async function liteparseVersion(): Promise<string | undefined> {
  try {
    const file = createRequire(import.meta.url).resolve("@llamaindex/liteparse/package.json");
    return (JSON.parse(await readFile(file, "utf8")) as { version?: string }).version;
  } catch {
    return undefined;
  }
}

export async function baselineReadiness(
  modelsDir: string,
  options: BaselineReadinessOptions = {},
): Promise<BaselineReadiness> {
  const pins = resolvePins(options.pins);
  const key = platformKey(options.platform);
  const pieces = {} as Record<BaselinePieceName, BaselinePiece>;
  const hf = ["huggingface.co", "github.com"];
  for (const name of ["siglip2", "clap", "whisper"] as const) {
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
  const tess = join(tessdataDir(modelsDir, pins), "eng.traineddata");
  pieces.ocr = {
    installed:
      (await sizeOf(tess)) === pins.ocr.bytes &&
      (await liteparseVersion()) === pins.ocr.engineVersion,
    version: `liteparse@${pins.ocr.engineVersion}+eng@${pins.ocr.commit}`,
    bytes: pins.ocr.bytes,
    title: BASELINE_TITLES.ocr,
    hosts: ["raw.githubusercontent.com"],
    path: dirname(tess),
  };
  const ff = pins.ffmpeg.builds[key];
  const ffPath = installedFfmpegPath(modelsDir, options.platform, pins);
  pieces.ffmpeg = {
    installed: ff !== undefined && (await sizeOf(ffPath)) === ff.bytes,
    version: pins.ffmpeg.release,
    bytes: ff?.bytes ?? 0,
    title: BASELINE_TITLES.ffmpeg,
    hosts: ["github.com", "release-assets.githubusercontent.com"],
    path: ffPath,
  };
  const br = pins.browser.builds[key];
  const brPath = join(modelsDir, "browsers");
  pieces.browser = {
    installed:
      br !== undefined &&
      br.sha256 !== "" &&
      (await sizeOf(join(modelsDir, "browsers", br.executable))) !== undefined,
    version: pins.browser.version,
    bytes: br?.bytes ?? 0,
    title: BASELINE_TITLES.browser,
    hosts: [
      "cdn.playwright.dev",
      "storage.googleapis.com",
      "playwright.download.prss.microsoft.com",
    ],
    path: brPath,
  };
  return { ready: BASELINE_PIECES.every((n) => pieces[n].installed), pieces };
}

async function setupOcr(modelsDir: string, pins: BaselinePins, download: Download) {
  const file = join(tessdataDir(modelsDir, pins), "eng.traineddata");
  if ((await sha256File(file)) === pins.ocr.sha256) return;
  await download({
    urls: [pins.ocr.url],
    version: pins.ocr.commit,
    sha256: pins.ocr.sha256,
    path: `tessdata/${pins.ocr.commit}/eng.traineddata`,
  });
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
  for (const name of ["siglip2", "clap", "whisper"] as const) {
    say(`${name}: ${BASELINE_TITLES[name]}`);
    await setupModel({
      modelsDir,
      manifest: pins.models[name],
      download,
      onProgress: (m) => say(`${name}: ${m}`),
      ...(options.platform === undefined ? {} : { platform: options.platform }),
    });
    if (name === "whisper") await chooseSpeech(modelsDir, DEFAULT_SPEECH_MODEL);
  }
  say(`ocr: ${BASELINE_TITLES.ocr}`);
  await setupOcr(modelsDir, pins, download);
  say(`ffmpeg: ${BASELINE_TITLES.ffmpeg}`);
  await setupFfmpeg(modelsDir, pins, download, options.platform);
  say(`browser: ${BASELINE_TITLES.browser}`);
  await setupBrowser(
    modelsDir,
    pins,
    options.platform,
    options.installBrowser ?? playwrightInstaller((m) => say(`browser: ${m}`)),
  );
  return baselineReadiness(modelsDir, options);
}

/** What an error caused by a missing baseline piece carries: the fix in its message, and the piece and the fix in its `details`. */
export function missingPiece(piece: BaselinePieceName): {
  fix: string;
  details: { piece: BaselinePieceName; title: string; setup: string; mcpTool: string };
} {
  return {
    fix: `Run \`gidx setup\` (or the MCP \`setup\` tool) to install ${BASELINE_TITLES[piece]} (${piece}).`,
    details: { piece, title: BASELINE_TITLES[piece], setup: "gidx setup", mcpTool: "setup" },
  };
}
