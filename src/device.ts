import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

export type Device = "auto" | "cpu";
export type Provider = "cuda" | "coreml" | "dml" | "cpu";
const models = ["siglip2", "clap", "text", "reranker", "whisper", "parakeet", "silero"] as const;
type ModelKey = (typeof models)[number];
export type Providers = Record<ModelKey, Provider | null>;

const scope = new AsyncLocalStorage<Device>();

export function withDevice<T>(device: Device, fn: () => T): T {
  return scope.run(device, fn);
}

export function currentDevice(): Device {
  const device = scope.getStore() ?? process.env.GIDX_DEVICE ?? "auto";
  if (device !== "cpu" && device !== "auto") throw new Error("GIDX_DEVICE must be cpu or auto");
  return device;
}

function provider(device: Device, platform: NodeJS.Platform, arch: string): Provider {
  if (device === "cpu") return "cpu";
  if (platform === "darwin" && arch === "arm64") return "coreml";
  if (platform === "linux" && arch === "x64") return "cuda";
  if (platform === "win32" && arch === "x64") return "dml";
  return "cpu";
}

function recordPath(dir: string, key: ModelKey) {
  return join(dir, `.provider-${key}`);
}

async function record(dir: string, key: ModelKey, value: Provider) {
  const file = recordPath(dir, key);
  const temp = `${file}.${randomUUID()}`;
  try {
    await writeFile(temp, value, { flag: "wx" });
    await rename(temp, file);
  } catch {
    // Installed weights can be read-only. Reporting must never interrupt inference.
    await rm(temp, { force: true }).catch(() => {});
  }
}

export async function readProviders(modelsDir: string): Promise<Providers> {
  const result = Object.fromEntries(models.map((key) => [key, null])) as Providers;
  await Promise.all(
    models.map(async (key) => {
      const value = await readFile(recordPath(modelsDir, key), "utf8").catch(() => null);
      result[key] =
        value === "cpu" || value === "cuda" || value === "dml" || value === "coreml" ? value : null;
    }),
  );
  return result;
}

/** Capture the device at construction even for models first used outside the device scope. */
export function modelSession<T>(
  modelsDir: string,
  key: ModelKey,
  load: (provider: Provider) => Promise<T>,
  host: { platform: NodeJS.Platform; arch: string } = process,
) {
  let selected = provider(currentDevice(), host.platform, host.arch);
  let pending: Promise<T> | undefined;

  async function open(device: Provider) {
    const model = await Promise.resolve()
      .then(() => load(device))
      .catch((error) => {
        if (device === "cpu") pending = undefined;
        throw error;
      });
    await record(modelsDir, key, device);
    return model;
  }

  async function run<R>(use: (model: T) => R | Promise<R>): Promise<R> {
    const attempted = selected;
    const session = (pending ??= open(attempted));
    try {
      return await use(await session);
    } catch (error) {
      if (attempted === "cpu") throw error;
      // Concurrent failures of the same session share one CPU replacement.
      if (pending === session) {
        selected = "cpu";
        pending = undefined;
        console.warn(`${key}: ${attempted} failed, falling back to CPU`);
      }
      return run(use);
    }
  }

  return { ready: () => run(() => {}), run };
}
