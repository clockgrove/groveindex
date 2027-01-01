import { statSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import type * as Lance from "@lancedb/lancedb";
import { GroveIndexError } from "./errors.ts";
import { assertSupportedPlatform } from "./platform.ts";

const installed = createRequire(import.meta.url);
const hint =
  "Run `npm install -g @clockgrove/groveindex` for a global install or `npm install @clockgrove/groveindex` in your project.";

type Target = { platform: string; arch: string; musl: boolean };

let detectedHost: Target | undefined;

function host(): Target {
  if (detectedHost) return detectedHost;
  const { platform, arch } = process;
  let musl = false;
  if (platform === "linux") {
    // Avoid synchronous reverse DNS for open sockets in a running server.
    const report = process.report as typeof process.report & { excludeNetwork: boolean };
    const previous = report.excludeNetwork;
    try {
      report.excludeNetwork = true;
      musl = !("glibcVersionRuntime" in (report.getReport() as { header: object }).header);
    } finally {
      report.excludeNetwork = previous;
    }
  }
  detectedHost = { platform, arch, musl };
  return detectedHost;
}

function file(path: string) {
  return statSync(path, { throwIfNoEntry: false })?.isFile() === true;
}

function present(check: () => boolean) {
  try {
    return check();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "MODULE_NOT_FOUND") return false;
    throw error;
  }
}

function lancePackage({ platform, arch, musl }: Target) {
  const suffix =
    platform === "linux" ? (musl ? "-musl" : "-gnu") : platform === "win32" ? "-msvc" : "";
  return `@lancedb/lancedb-${platform}-${arch}${suffix}`;
}

function hasLance(root: NodeRequire, name: string) {
  return present(() => file(createRequire(root.resolve("@lancedb/lancedb")).resolve(name)));
}

const lancePart = (name: string) => `LanceDB (${name})`;

function missing(part: string) {
  return new GroveIndexError(
    "native_missing",
    `${part} is missing. Its download probably failed.`,
    {
      hint,
      details: { part },
    },
  );
}

export async function loadLance(): Promise<typeof Lance> {
  try {
    return await import("@lancedb/lancedb");
  } catch (error) {
    const name = lancePackage(host());
    if (!hasLance(installed, name)) throw missing(lancePart(name));
    throw error;
  }
}

/** Resolve from the package that loads each binding, including nested npm and pnpm installs. */
export function missingNative(root = installed, target = host(), checkSherpa = true) {
  assertSupportedPlatform(target);
  const { platform, arch, musl } = target;
  const lance = lancePackage(target);
  const speech = `sherpa-onnx-${platform === "win32" ? "win" : platform}-${arch}`;
  const sharp = `${musl ? "linuxmusl" : platform}-${arch}`;
  const runtime =
    platform === "win32"
      ? "onnxruntime.dll"
      : platform === "darwin"
        ? "libonnxruntime.1.dylib"
        : "libonnxruntime.so.1";
  const parts: string[] = [];
  const missingLance = !hasLance(root, lance);
  if (missingLance) parts.push(lancePart(lance));
  if (
    !present(() => {
      const entry = createRequire(root.resolve("@huggingface/transformers")).resolve(
        "onnxruntime-node",
      );
      const bin = join(dirname(entry), "..", "bin", "napi-v6", platform, arch);
      return file(join(bin, "onnxruntime_binding.node")) && file(join(bin, runtime));
    })
  )
    parts.push(`ONNX Runtime (onnxruntime-node/bin/napi-v6/${platform}/${arch})`);
  if (
    checkSherpa &&
    !present(() =>
      file(createRequire(root.resolve("sherpa-onnx-node")).resolve(`${speech}/sherpa-onnx.node`)),
    )
  )
    parts.push(`Speech runtime (${speech})`);
  if (
    !present(() => {
      const fromSharp = createRequire(root.resolve("sharp"));
      const entry = fromSharp.resolve(`@img/sharp-${sharp}/sharp.node`);
      // The exported sharp.node is a JS wrapper around a versioned binary.
      const binary = entry.endsWith(".node")
        ? entry
        : join(
            dirname(entry),
            "lib",
            `sharp-${sharp}-${fromSharp("../package.json").version}.node`,
          );
      return (
        file(binary) &&
        (platform === "win32" || file(fromSharp.resolve(`@img/sharp-libvips-${sharp}/binary`)))
      );
    })
  )
    parts.push(`Picture library (sharp ${sharp})`);
  return { missingLance, parts };
}

export function checkNativeInstall(speech: string | undefined) {
  const {
    parts: [part],
  } = missingNative(installed, host(), speech === "parakeet-tdt-0.6b-v3");
  if (part) throw missing(part);
}

export function nativeStatus() {
  const { missingLance, parts } = missingNative();
  const report = parts.length ? { missingNative: parts, hint } : undefined;
  return { missingLance, report };
}
