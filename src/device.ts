import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile, rename, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { basename, dirname, join } from "node:path";
import { GroveIndexError } from "./errors.ts";

export type Device = "auto" | "cpu";
export type Provider = "cuda" | "coreml" | "dml" | "cpu";
const models = ["siglip2", "clap", "text", "reranker", "whisper", "parakeet", "silero"] as const;
type ModelKey = (typeof models)[number];
/** The provider each model last ran on; null when it has not run. */
export type Providers = Record<
  "siglip2" | "clap" | "text" | "reranker" | "whisper" | "parakeet" | "silero",
  Provider | `${Exclude<Provider, "cpu">} (requested, unverified)` | null
>;

/**
 * For every model session. By default the threads of a session keep a processor busy for a while
 * after each call, waiting for the next, which other sessions and the search itself then lack.
 */
export const SESSION_OPTIONS = {
  extra: { session: { intra_op: { allow_spinning: "0" }, inter_op: { allow_spinning: "0" } } },
};

const scope = new AsyncLocalStorage<Device>();

export function withDevice<T>(device: Device, fn: () => T): T {
  return scope.run(device, fn);
}

export function currentDevice(): Device {
  const device = scope.getStore() ?? process.env.GROVEINDEX_DEVICE ?? "auto";
  if (device !== "cpu" && device !== "auto")
    throw new Error("GROVEINDEX_DEVICE must be cpu or auto");
  return device;
}

function provider(device: Device, platform: NodeJS.Platform, arch: string): Provider {
  if (device === "cpu") return "cpu";
  if (platform === "darwin" && arch === "arm64") return "coreml";
  if (platform === "linux" && arch === "x64") return "cuda";
  if (platform === "win32" && arch === "x64") return "dml";
  return "cpu";
}

/** Where an NVIDIA driver shows itself: on Linux, and under WSL. */
const NVIDIA = ["/proc/driver/nvidia", "/dev/nvidiactl", "/usr/lib/wsl/lib/libnvidia-ml.so.1"];

let cuda: { lacks?: string } | undefined;

let asked = false;

/** Notes that `auto` was set by hand, so a machine that then runs on the CPU is told, driver or not. */
export function askedForAccelerator(): void {
  asked = true;
}

/**
 * The library CUDA lacks on this machine, found once by loading what ONNX Runtime would load, so
 * that no session is made only to fail. A machine with an NVIDIA driver, or one where `auto` was set by hand, is told, once.
 */
function cudaLacks(): string | undefined {
  if (cuda) return cuda.lacks;
  cuda = {};
  try {
    // The runtime is a dependency of the library that runs the models, so it is found from there.
    const from = createRequire(import.meta.url);
    const runtime = createRequire(from.resolve("@huggingface/transformers")).resolve(
      "onnxruntime-node",
    );
    const library = join(
      dirname(dirname(runtime)),
      "bin/napi-v6/linux/x64/libonnxruntime_providers_cuda.so",
    );
    process.dlopen({ exports: {} }, library);
  } catch (error) {
    // Any other failure says nothing of CUDA: the library is no Node module, and loads as one never.
    const lacks = /^(\S+): cannot open shared object file/.exec((error as Error).message)?.[1];
    if (lacks === undefined) return undefined;
    cuda.lacks = basename(lacks);
    const told =
      asked || process.env.GROVEINDEX_DEVICE === "auto" || NVIDIA.some((path) => existsSync(path));
    if (told) console.warn(`no CUDA libraries (${cuda.lacks} not found), using the CPU`);
  }
  return cuda.lacks;
}

const here = { platform: process.platform, arch: process.arch, cudaLacks };

function recordPath(dir: string, key: ModelKey) {
  return join(dir, `.provider-${key}`);
}

async function record(dir: string, key: ModelKey, value: Provider, eager: boolean) {
  const file = recordPath(dir, key);
  const temp = `${file}.${randomUUID()}`;
  try {
    // Opening an index for status can eagerly load models. Never replace an observation then.
    if (eager) {
      await writeFile(file, value, { flag: "wx" });
      return;
    }
    await writeFile(temp, value, { flag: "wx" });
    await rename(temp, file);
  } catch (error) {
    if (eager && (error as NodeJS.ErrnoException).code === "EEXIST") return;
    console.warn(`${key}: could not record provider ${value}, status may be stale`);
    if (!eager) await rm(temp, { force: true }).catch(() => {});
  }
}

/** Records the provider a model that another package runs was last seen on. */
export const recordProvider = (dir: string, key: ModelKey, value: Provider): Promise<void> =>
  record(dir, key, value, false);

export async function readProviders(modelsDir: string): Promise<Providers> {
  const result = Object.fromEntries(models.map((key) => [key, null])) as Providers;
  await Promise.all(
    models.map(async (key) => {
      const value = await readFile(recordPath(modelsDir, key), "utf8").catch(() => null);
      if (value === "cpu") result[key] = value;
      else if (value === "cuda" || value === "dml" || value === "coreml") {
        result[key] =
          key === "parakeet" || key === "silero" ? `${value} (requested, unverified)` : value;
      }
    }),
  );
  return result;
}

export function selectedProvider(
  host: { platform: NodeJS.Platform; arch: string; cudaLacks?: () => string | undefined } = here,
): Provider {
  const selected = provider(currentDevice(), host.platform, host.arch);
  return selected === "cuda" && host.cudaLacks?.() !== undefined ? "cpu" : selected;
}

/** Capture the device at construction even for models first used outside the device scope. */
export function modelSession<T>(
  modelsDir: string,
  key: ModelKey,
  load: (provider: Provider) => Promise<T>,
  host: { platform: NodeJS.Platform; arch: string; cudaLacks?: () => string | undefined } = here,
) {
  let selected = selectedProvider(host);
  let pending: Promise<T> | undefined;

  let recorded: Promise<void> | undefined;

  const missingModel = (error: unknown) =>
    error instanceof GroveIndexError && error.code === "model_missing";

  async function open(device: Provider, eager: boolean) {
    const model = await Promise.resolve()
      .then(() => load(device))
      .catch((error) => {
        if (device === "cpu" || missingModel(error)) pending = undefined;
        throw error;
      });
    if (eager) await record(modelsDir, key, device, true);
    return model;
  }

  async function execute<R>(use: (model: T) => R | Promise<R>, eager: boolean): Promise<R> {
    const attempted = selected;
    const session = (pending ??= open(attempted, eager));
    try {
      const model = await session;
      if (!eager) await (recorded ??= record(modelsDir, key, attempted, false));
      return await use(model);
    } catch (error) {
      if (attempted === "cpu" || missingModel(error)) throw error;
      // Concurrent failures of the same session share one CPU replacement.
      if (pending === session) {
        selected = "cpu";
        recorded = undefined;
        pending = undefined;
        console.warn(`${key}: ${attempted} failed, falling back to CPU`);
      }
      return execute(use, eager);
    }
  }

  const active = new Set<Promise<unknown>>();
  let disposing: Promise<void> | undefined;

  async function run<R>(use: (model: T) => R | Promise<R>, eager = false) {
    while (disposing) await disposing;
    const work = execute(use, eager);
    active.add(work);
    try {
      return await work;
    } finally {
      active.delete(work);
    }
  }

  async function dispose(release: (model: T) => Promise<unknown>) {
    // Include retries in the drain and keep new calls out until release finishes.
    await Promise.allSettled(active);
    const session = pending;
    pending = undefined;
    recorded = undefined;
    if (session) await release(await session);
  }

  return {
    get provider() {
      return selected;
    },
    dispose(release: (model: T) => Promise<unknown>) {
      return (disposing ??= dispose(release).finally(() => {
        disposing = undefined;
      }));
    },
    ready: () => run(() => {}, true),
    run: <R>(use: (model: T) => R | Promise<R>) => run(use),
  };
}
