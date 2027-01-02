import { existsSync, readFileSync } from "node:fs";
import { copyFile, link, lstat, mkdir, mkdtemp, readdir, rename, rm, stat } from "node:fs/promises";
import { createRequire } from "node:module";
import { basename, dirname, join, resolve } from "node:path";
import type { BaselinePiece } from "./contract/baseline.ts";
import { cudaPackages, cudnnPackage, extractCuda } from "./cuda-files.ts";
import { GroveIndexError } from "./errors.ts";
import { hold } from "./ledger-lock.ts";
import { runtimeEntry } from "./onnx.ts";
import { sha256File } from "./setup.ts";

const version = "1.31.1";
const runtime = "libonnxruntime.so.1";
const provider = "libonnxruntime_providers_cuda.so";
// ONNX Runtime must set the provider host before loading either provider library.
const order = [
  "libcudart.so.13",
  "libcublasLt.so.13",
  "libcublas.so.13",
  "libcurand.so.10",
  runtime,
];
const require = createRequire(import.meta.url);
const libraries = new Map<string, object>();

function dynamicLibrary(path: string) {
  // Node emits this warning synchronously on first require, including for CLI probes.
  const emit = process.emitWarning;
  process.emitWarning = new Proxy(emit, {
    apply(target, receiver, args) {
      if (
        args[1] === "ExperimentalWarning" &&
        args[0] === "FFI is an experimental feature and might change at any time"
      )
        return;
      return Reflect.apply(target, receiver, args);
    },
  });
  try {
    const { DynamicLibrary } = require("node:ffi");
    return new DynamicLibrary(path);
  } finally {
    process.emitWarning = emit;
  }
}

function open(path: string) {
  // Retain every dependency for the lifetime of the binding.
  const library = dynamicLibrary(path);
  libraries.set(path, library);
  return library;
}

export const cudaHost = {
  platform: process.platform as NodeJS.Platform,
  arch: process.arch as string,
  driver() {
    return ["/proc/driver/nvidia", "/dev/nvidiactl", "/usr/lib/wsl/lib/libnvidia-ml.so.1"].some(
      (p) => existsSync(p),
    );
  },
  card() {
    const driver = libraries.get("libcuda.so.1") ?? open("libcuda.so.1");
    return driver.getFunction("cuInit", { arguments: ["u32"], return: "i32" })(0) === 0;
  },
  package() {
    const entry = runtimeEntry();
    const root = dirname(dirname(entry));
    return {
      dir: join(root, "bin/napi-v6/linux/x64"),
      version: JSON.parse(readFileSync(join(root, "package.json"), "utf8")).version as string,
      imported: !!require.cache[entry],
    };
  },
  checkProvider(path: string) {
    dynamicLibrary(path).close();
  },
  load(path: string) {
    if (!libraries.has(path)) open(path);
  },
  dependency(name: string) {
    // A private preload also satisfies dlopen by soname. Keep verifying its file.
    if ([...libraries.keys()].some((path) => path !== name && basename(path) === name))
      return false;
    try {
      cudaHost.load(name);
      return true;
    } catch {
      return false;
    }
  },
  cudnn() {
    return ["libcudnn.so.9", "libcudnn.so"].some((name) => {
      try {
        open(name);
        return true;
      } catch {
        return false;
      }
    });
  },
};

function folder(modelsDir: string) {
  return resolve(modelsDir, "cuda", version);
}
function requirement() {
  if (cudaHost.platform !== "linux" || cudaHost.arch !== "x64") return "CUDA requires Linux x64";
  if (cudaHost.driver()) {
    try {
      if (cudaHost.card()) return;
    } catch {
      return "CUDA requires a working NVIDIA driver (libcuda.so.1)";
    }
  }
  return "CUDA requires a working NVIDIA driver (libcuda.so.1) and card";
}

async function present(dir: string, files: { name: string; bytes?: number }[]) {
  const sizes = await Promise.all(
    files.map(async (f) => {
      const info = await stat(join(dir, f.name)).catch(() => undefined);
      return info?.isFile() && (f.bytes === undefined ? info.size > 0 : info.size === f.bytes);
    }),
  );
  return sizes.every(Boolean);
}

function privatePackages() {
  const system = new Set(order.filter((name) => name !== runtime && cudaHost.dependency(name)));
  return cudaPackages
    .map((pkg) => ({
      ...pkg,
      files: pkg.files.filter((file) => !system.has(file.name)),
    }))
    .filter((pkg) => pkg.files.length);
}

export async function cudaInstalled(modelsDir: string) {
  const dir = folder(modelsDir);
  if (!existsSync(join(dir, runtime))) return false;
  return present(dir, [...privatePackages().flatMap((p) => p.files), { name: runtime }]);
}

function systemProvider(path: string) {
  try {
    cudaHost.checkProvider(path);
  } catch (error) {
    // ONNX Runtime binds this symbol only when it loads the provider itself.
    if (!(error instanceof Error && error.message.includes("undefined symbol: Provider_GetHost")))
      throw error;
  }
}

function privateCudnn() {
  return [...libraries.keys()].find(
    (path) => basename(path) === "libcudnn.so.9" && path !== "libcudnn.so.9",
  );
}

function cudaPlan(modelsDir: string, media: boolean) {
  const pkg = cudaHost.package();
  const dir = folder(modelsDir);
  let base = true;
  if (!active) {
    try {
      systemProvider(join(pkg.dir, provider));
      base = false;
    } catch {
      // Use the pinned provider and its dependencies.
    }
  }
  const dnn = media && (!!privateCudnn() || !cudaHost.cudnn());
  const packages = [...(base ? privatePackages() : []), ...(dnn ? [cudnnPackage] : [])];
  return { pkg, dir, base, packages };
}

// Approximate the pinned range downloads in proportion to missing unpacked bytes.
function estimate(files: typeof cudnnPackage.files, missing: string[], mb: number) {
  const total = files.reduce((n, f) => n + f.bytes, 0);
  const needed = files.reduce((n, f) => n + (missing.includes(f.name) ? f.bytes : 0), 0);
  return Math.ceil((mb * needed) / total);
}

export async function cudaPiece(
  modelsDir: string,
  install?: (message: string) => void,
): Promise<BaselinePiece | undefined> {
  if (requirement()) return;
  const piece: BaselinePiece = {
    installed: false,
    version,
    bytes: 0,
    title: "NVIDIA CUDA and cuDNN",
    hosts: [],
    path: folder(modelsDir),
  };
  let missing = "CUDA or cuDNN";
  try {
    const plan = cudaPlan(modelsDir, true);
    const files = plan.packages.flatMap((p) => p.files);
    piece.hosts = [...new Set(plan.packages.map((p) => new URL(p.url).hostname))];
    piece.bytes = files.reduce((n, f) => n + f.bytes, 0);
    if (install) {
      await installPlan(plan, install, (group) => {
        missing = group;
      });
      piece.installed = true;
    } else {
      piece.installed = await present(plan.dir, plan.base ? [...files, { name: runtime }] : files);
    }
  } catch (error) {
    piece.warning = `Missing ${missing} files (${error instanceof Error ? error.message : error}). Affected models will use the CPU. Run gidx setup to retry.`;
  }
  return piece;
}

/** Install the pinned Linux x64 CUDA provider and NVIDIA dependencies under a models folder. */
export async function installCuda({
  modelsDir,
  media = true,
  onProgress = () => {},
}: {
  modelsDir: string;
  /** Set false for text models alone. */
  media?: boolean;
  onProgress?: (message: string) => void;
}): Promise<{ dir: string }> {
  const needs = requirement();
  if (needs) throw new GroveIndexError("platform_unsupported", needs);
  return installPlan(cudaPlan(modelsDir, media), onProgress);
}

/**
 * Take files from onnxruntime-node, whose install script brings the provider, or from an earlier
 * version's folder. Returns the names left to download.
 */
async function reuse(pkgDir: string, dir: string, stage: string, files: typeof cudnnPackage.files) {
  const earlier = (await readdir(dirname(dir), { withFileTypes: true }))
    .filter(
      (entry) =>
        entry.isDirectory() && entry.name !== version && /^\d+\.\d+\.\d+$/.test(entry.name),
    )
    .map((entry) => join(dirname(dir), entry.name));
  const downloads = await Promise.all(
    files.map(async (file) => {
      for (const folder of [pkgDir, ...earlier]) {
        const old = join(folder, file.name);
        const info = await lstat(old).catch(() => undefined);
        if (!info?.isFile() || info.size !== file.bytes) continue;
        const target = join(stage, file.name);
        try {
          await link(old, target).catch(() => copyFile(old, target));
          if ((await sha256File(target)) === file.sha256) return;
        } catch {
          // An unreadable copy must not prevent a fresh download.
        }
        await rm(target, { force: true });
      }
      return file.name;
    }),
  );
  return downloads.filter((name) => name !== undefined);
}

async function stages(dir: string) {
  const paths: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (entry.isDirectory() && /^\.install-[a-zA-Z0-9]{6}$/.test(entry.name))
      paths.push(join(dir, entry.name));
  }
  return paths;
}

// Never wait on another installer while cleaning other runtimes.
async function cleanCuda(root: string, packages: typeof cudaPackages) {
  const heldVersion = packages.length ? version : undefined;
  const skipped = new Set([...cudaPackages, cudnnPackage].map((pkg) => pkg.sha256));
  for (const pkg of packages) skipped.delete(pkg.sha256);
  const entries = await readdir(root, { withFileTypes: true });
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const cache = /^\.(\d+\.\d+\.\d+)-([a-f0-9]{64})\.parts$/.exec(entry.name);
    if (!cache && !/^\d+\.\d+\.\d+$/.test(entry.name)) continue;
    const runtimeVersion = cache?.[1] ?? entry.name;
    if (cache && runtimeVersion === version && skipped.has(cache[2]!)) continue;
    if (!cache && runtimeVersion === heldVersion) continue;
    const path = join(root, entry.name);
    const leftovers = cache ? [path] : await stages(path);
    if (!leftovers.length) continue;
    const lock =
      runtimeVersion === heldVersion ? undefined : hold(join(root, runtimeVersion + ".lock"));
    if (runtimeVersion !== heldVersion && !lock) continue;
    try {
      for (const leftover of leftovers) await rm(leftover, { recursive: true, force: true });
    } finally {
      lock?.release();
    }
  }
}

async function installPlan(
  { pkg, dir, base, packages }: ReturnType<typeof cudaPlan>,
  onProgress: (message: string) => void,
  onMissing?: (group: string) => void,
) {
  if (!packages.length) {
    if (existsSync(dirname(dir))) await cleanCuda(dirname(dir), packages);
    return { dir };
  }
  if (base && pkg.version !== version)
    throw new GroveIndexError(
      "version_unsupported",
      `CUDA requires onnxruntime-node ${version}, found ${pkg.version}`,
    );
  const source = join(pkg.dir, runtime);
  const digest = base ? await sha256File(source) : undefined;
  if (base && !digest) throw new GroveIndexError("not_found", `Cannot read ${source}`);
  await mkdir(dir, { recursive: true });
  const lock = hold(join(dirname(dir), version + ".lock"));
  if (!lock) throw new GroveIndexError("store_locked", "CUDA installation already in progress");
  try {
    const cache = (archive: typeof cudnnPackage) =>
      join(dirname(dir), `.${version}-${archive.sha256}.parts`);
    for (const stage of await stages(dir)) await rm(stage, { recursive: true, force: true });
    const files = [
      ...packages.flatMap((p) => p.files),
      ...(digest ? [{ name: runtime, sha256: digest }] : []),
    ];
    const missing = (
      await Promise.all(
        files.map(async (f) =>
          (await sha256File(join(dir, f.name))) === f.sha256 ? undefined : f.name,
        ),
      )
    ).filter((name) => name !== undefined);
    if (missing.length) {
      const stage = await mkdtemp(join(dir, ".install-"));
      try {
        const pending = packages
          .flatMap((pkg) => pkg.files)
          .filter((f) => missing.includes(f.name));
        const downloads = await reuse(pkg.dir, dir, stage, pending);
        // Compressed, the provider is about 229 MB and the other text libraries 484 MB.
        const textMB =
          estimate(cudaPackages[0]!.files, downloads, 229) +
          estimate(
            cudaPackages.slice(1).flatMap((p) => p.files),
            downloads,
            484,
          );
        const mediaMB = estimate(cudnnPackage.files, downloads, 408);
        const group = mediaMB ? (textMB ? "CUDA and cuDNN" : "cuDNN") : "CUDA";
        onMissing?.(group);
        if (textMB + mediaMB)
          onProgress(
            `NVIDIA card detected. Downloading about ${textMB + mediaMB} MB for ${group}.`,
          );
        const targets = new Map(downloads.map((name) => [name, join(stage, name)]));
        // Publish a complete text set before risking a failure in the optional media set.
        if (missing.includes(runtime)) await copyFile(source, join(stage, runtime));
        for (const media of [false, true]) {
          const archives = packages.filter((pkg) => (pkg === cudnnPackage) === media);
          if (media) onMissing?.("cuDNN");
          for (const archive of archives) {
            if (archive.files.some((f) => targets.has(f.name)))
              await extractCuda(archive, targets, onProgress, cache(archive));
          }
          for (const file of archives.flatMap((pkg) => pkg.files)) {
            if (missing.includes(file.name))
              await rename(join(stage, file.name), join(dir, file.name));
          }
          for (const archive of archives)
            await rm(cache(archive), { recursive: true, force: true });
          if (!media && missing.includes(runtime))
            await rename(join(stage, runtime), join(dir, runtime));
        }
      } finally {
        await rm(stage, { recursive: true, force: true });
      }
    }
    await cleanCuda(dirname(dir), packages);
  } finally {
    lock.release();
  }
  onProgress(`CUDA ${version} verified in ${dir}`);
  return { dir };
}

export type CudaBaseStatus =
  { available: true; source: "system" | "models" } | { available: false; reason: string };
export function missingLibrary(error: unknown) {
  const match = error instanceof Error ? /[\w.+-]+\.so(?:\.\d+)*/.exec(error.message) : null;
  return match?.[0];
}

// Retain only the last successful load of each set. Check inode and change
// time as well as size so a replacement still has to pass verification.
async function snapshot(paths: string[]) {
  return Promise.all(
    paths.map(async (path) => {
      const info = await stat(path, { bigint: true }).catch(() => undefined);
      if (!info?.isFile()) return;
      return {
        size: Number(info.size),
        key: `${path}:${info.dev}:${info.ino}:${info.ctimeNs}:${info.size}`,
      };
    }),
  );
}

function unchanged(files: Awaited<ReturnType<typeof snapshot>>, keys: string[] | undefined) {
  return keys?.length === files.length && files.every((file, i) => file && file.key === keys[i]);
}

let baseKeys: string[] | undefined;
let verifiedMedia: { dir: string; keys?: string[] } | undefined;
let active: string | undefined;
export async function probeCudaBase(modelsDir: string): Promise<CudaBaseStatus> {
  const needs = requirement();
  if (needs) return { available: false, reason: needs };
  let path = runtime;
  try {
    const pkg = cudaHost.package();
    const dir = folder(modelsDir);
    path = join(pkg.dir, provider);
    if (!active) {
      try {
        systemProvider(path);
        return { available: true, source: "system" };
      } catch (error) {
        if (!existsSync(dir)) throw error;
      }
    }
    if (pkg.version !== version)
      return {
        available: false,
        reason: `${runtime} needs onnxruntime-node ${version}, found ${pkg.version}`,
      };
    if (active !== dir && (active || pkg.imported))
      return {
        available: false,
        reason: `${runtime} already loaded, restart to use this CUDA install`,
      };
    // A models directory can be replaced between installation and use. Verify before executing native code.
    const files = privatePackages().flatMap((p) => p.files);
    const state = await snapshot([
      ...files.map((f) => join(dir, f.name)),
      join(dir, runtime),
      join(pkg.dir, runtime),
    ]);
    if (active === dir && unchanged(state, baseKeys)) return { available: true, source: "models" };
    const invalid = await Promise.all(
      files.map(async (f) => (await sha256File(join(dir, f.name))) !== f.sha256),
    );
    const bad = files.find((_, i) => invalid[i]);
    if (bad) return { available: false, reason: `${bad.name} missing or wrong SHA-256` };
    const [copy, source] = await Promise.all(
      [dir, pkg.dir].map((root) => sha256File(join(root, runtime))),
    );
    if (!copy || copy !== source)
      return { available: false, reason: `${runtime} missing or differs from onnxruntime-node` };
    for (const name of order) {
      if (name !== runtime && !files.some((f) => f.name === name)) continue;
      path = join(dir, name);
      cudaHost.load(path);
      if (name === runtime) active = dir;
    }
    baseKeys = state.map((file) => file?.key ?? "");
    return { available: true, source: "models" };
  } catch (error) {
    return {
      available: false,
      reason: `${missingLibrary(error) ?? basename(path)} could not load`,
    };
  }
}

// dlopen by name can find a previously preloaded private library. Do not
// mistake that handle for an independent system installation on a later probe.
export async function mediaFailure(modelsDir: string): Promise<string | undefined> {
  const dir = folder(modelsDir);
  const files = cudnnPackage.files;
  const loaded = privateCudnn();
  if (loaded && dirname(loaded) !== dir)
    return "cuDNN already loaded from another folder, restart to switch";
  if (!loaded && cudaHost.cudnn()) {
    verifiedMedia = { dir };
    return;
  }
  const state = await snapshot(files.map((file) => join(dir, file.name)));
  if (unchanged(state, verifiedMedia?.keys)) return;
  verifiedMedia = undefined;
  if (state.every((file) => !file)) return "no libcudnn.so for its convolutions";
  const missing = files.find((file, i) => state[i]?.size !== file.bytes);
  if (missing) return missing.name + " missing or wrong size";
  const hashes = await Promise.all(files.map((file) => sha256File(join(dir, file.name))));
  const bad = files.find((file, i) => hashes[i] !== file.sha256);
  if (bad) return bad.name + " wrong SHA-256";

  // The front end opens its companions by name on demand. Make the graph
  // available before the engines and keep every handle alive.
  const names = new Set(["libcudnn.so.9", "libcudnn_graph.so.9", ...files.map((f) => f.name)]);
  for (const name of names) {
    try {
      cudaHost.load(join(dir, name));
    } catch {
      return name + " could not load";
    }
  }
  verifiedMedia = { dir, keys: state.map((file) => file?.key ?? "") };
}

export type CudaStatus = CudaBaseStatus & { media: boolean };

// Without local media models, status can report a previous load but must
// not initialize the driver or load any libraries itself.
export async function knownCudaMedia(modelsDir: string) {
  const dir = folder(modelsDir);
  const verified = verifiedMedia;
  if (verified?.dir !== dir) return false;
  if (!verified.keys) return true;
  return unchanged(
    await snapshot(cudnnPackage.files.map((file) => join(dir, file.name))),
    verified.keys,
  );
}

/** Checks CUDA and cuDNN without importing Transformers or opening a model. */
export async function probeCuda(modelsDir: string): Promise<CudaStatus> {
  const base = await probeCudaBase(modelsDir);
  return { ...base, media: base.available && (await mediaFailure(modelsDir)) === undefined };
}
