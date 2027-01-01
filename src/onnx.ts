import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { locks } from "node:worker_threads";

export function runtimeEntry() {
  return createRequire(import.meta.resolve("@huggingface/transformers")).resolve(
    "onnxruntime-node",
  );
}

// The supported Node type declarations predate node:ffi.
type Ffi = {
  DynamicLibrary: new (
    name: string,
  ) => {
    getFunction<R extends "pointer" | "uint32">(
      name: string,
      signature: { arguments: string[]; return: R },
    ): (...args: (Buffer | bigint | number)[]) => R extends "pointer" ? bigint : number;
    close(): void;
  };
};

export function nodeFfi() {
  // Node emits this warning synchronously on first access. Never leave a filter across an await.
  const emit = process.emitWarning;
  try {
    process.emitWarning = new Proxy(emit, {
      apply(target, receiver, args) {
        if (
          args[1] === "ExperimentalWarning" &&
          typeof args[0] === "string" &&
          args[0].startsWith("FFI is an experimental feature")
        )
          return;
        return Reflect.apply(target, receiver, args);
      },
    });
    const ffi = process.getBuiltinModule("node:ffi") as Ffi | undefined;
    if (!ffi?.DynamicLibrary) throw new Error("Node has no node:ffi DynamicLibrary");
    return ffi;
  } finally {
    process.emitWarning = emit;
  }
}

function preload(path: string) {
  // Module caches are per worker. Serialize the Windows process-wide check and load.
  return locks.request("groveindex:onnxruntime.dll", () => {
    const { DynamicLibrary } = nodeFfi();
    const kernel = new DynamicLibrary("kernel32.dll");
    try {
      const file = Buffer.from(path + "\0", "utf16le");
      const loaded = kernel.getFunction("GetModuleHandleW", {
        arguments: ["buffer"],
        return: "pointer",
      });
      if (loaded(file)) return;
      // LOAD_WITH_ALTERED_SEARCH_PATH finds dependencies beside the DLL. Keep this loader
      // reference until process exit, even if the worker opening the first session exits.
      const load = kernel.getFunction("LoadLibraryExW", {
        arguments: ["buffer", "pointer", "uint32"],
        return: "pointer",
      });
      if (!load(file, 0n, 8)) throw new Error("LoadLibraryExW failed");
    } finally {
      kernel.close();
    }
  });
}

export function onnxLoader(
  host: Pick<NodeJS.Process, "platform" | "arch">,
  load: (path: string) => Promise<void>,
) {
  let pending: Promise<string | undefined> | undefined;
  async function prepare() {
    let file = "onnxruntime-node/bin/napi-v6/win32/x64/onnxruntime.dll";
    try {
      file = join(
        dirname(runtimeEntry()),
        "..",
        "bin",
        "napi-v6",
        "win32",
        "x64",
        "onnxruntime.dll",
      );
      await load(file);
    } catch (error) {
      const system = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "onnxruntime.dll");
      const message = `Could not preload ${file} (${error}). Windows may select ${system}. Update Node.js to a version with node:ffi enabled, reinstall GroveIndex and restart the process.`;
      // A mismatched native binding can terminate the process before JS can catch an error.
      console.warn(message);
      return message;
    }
  }
  return async function withOnnx<T>(open: () => Promise<T>): Promise<T> {
    if (host.platform !== "win32" || host.arch !== "x64") return open();
    const diagnostic = await (pending ??= prepare());
    try {
      return await open();
    } catch (error) {
      if (diagnostic) {
        if (!(error instanceof Error)) throw new Error(`${error} ${diagnostic}`, { cause: error });
        if (!error.message.includes(diagnostic)) error.message += ` ${diagnostic}`;
      }
      throw error;
    }
  };
}

export const withOnnx = onnxLoader(process, preload);
export const transformers = () => withOnnx(() => import("@huggingface/transformers"));
