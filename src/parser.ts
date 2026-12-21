import { existsSync, readFileSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { extname, join } from "node:path";
import { sha256Hex } from "./source.ts";
import {
  ConvertError,
  defaultLimits,
  defaultRegistry,
  mistralOcrConverter,
  visionConverter,
} from "@clockgrove/groveconvert";
import type {
  CanonicalDocument,
  Converter,
  ConverterInput,
  ConverterResult,
  DocumentWithAssets,
  Estimate,
  Hints,
  VisionRoute,
} from "@clockgrove/groveconvert";
import { GroveIndexError } from "./errors.ts";
import { runSandbox } from "./sandbox.ts";

const ext = extname(import.meta.filename);

// Recreate the installed dependency graph under private names. In particular,
// pnpm links often point outside a package and hoisted installs share a root
// with unrelated applications. Neither the project nor its ancestors are mounted.
function runtime() {
  const files: [string, string][] = [
    [join(import.meta.dirname, "../package.json"), "/app/package.json"],
  ];
  const links: [string, string][] = [];
  for (const name of ["parser-worker", "canonical", "version", "errors"]) {
    files.push([join(import.meta.dirname, name + ext), "/app/src/" + name + ext]);
  }
  const packages = new Map<string, string>();
  function mount(from: string, parent: string, name: string) {
    const paths = createRequire(join(from, "package.json")).resolve.paths(name) ?? [];
    const location = paths
      .filter((p) => p.endsWith("/node_modules"))
      .map((p) => join(p, name))
      .find((p) => existsSync(join(p, "package.json")));
    if (!location) return;
    const root = realpathSync(location);
    const dest = join(parent, "node_modules", name);
    const known = packages.get(root);
    const dir = known ?? "/deps/" + packages.size;
    links.push([dir + "/pkg", dest]);
    if (known) return;
    packages.set(root, dir);
    files.push([root, dir + "/pkg"]);
    const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
    for (const dep of Object.keys({ ...manifest.dependencies, ...manifest.optionalDependencies })) {
      mount(root, dir, dep);
    }
  }
  for (const name of ["@clockgrove/groveconvert", "ajv", "ajv-formats", "csv-parse"])
    mount(import.meta.dirname, "/app", name);
  return { files, links };
}

let modules: ReturnType<typeof runtime> | undefined;
type Assets = [string, string][];
type Prepared = { mediaType: string; forecast?: Estimate };
type Hosted = { model: string; route?: VisionRoute };
type Extension = Pick<Converter, "id" | "revision" | "leavesMachine" | "accepts">;
export type Request = { name: string } & (
  | { op: "detect" }
  | { op: "text"; mediaType: string }
  | { op: "convert"; converter: string }
  | { op: "estimate"; converter: string }
  | { op: "prepare"; extension: Extension; hosted?: Hosted }
  | {
      op: "finish";
      extension: Extension;
      forecast: Estimate;
      result: Omit<ConverterResult, "assetBytes">;
      assets: Assets;
    }
  | { op: "child"; hints?: Hints }
);
async function parse<T>(bytes: Uint8Array, request: Request): Promise<T> {
  try {
    // Limit Wasm reservations to 4096 pages (256 MiB) so Node can load
    // TypeScript and start the GroveConvert worker within RLIMIT_AS.
    const { stdout, stderr, code } = await runSandbox(
      process.execPath,
      [
        "--disable-wasm-trap-handler",
        "--wasm-max-mem-pages=4096",
        "--v8-pool-size=1",
        "/app/src/parser-worker" + ext,
      ],
      {
        input: bytes,
        stdin: Buffer.from(JSON.stringify(request)),
        runtime: (modules ??= runtime()),
      },
    );
    if (code !== 0) throw new Error(stderr);
    const reply = JSON.parse(Buffer.from(stdout).toString());
    if (reply.error) {
      const { kind, code, message, details } = reply.error;
      if (kind === "convert") throw new ConvertError(code, message, details);
      if (kind === "index") throw new GroveIndexError(code, message, { details });
      throw new Error(message);
    }
    if (!("value" in reply)) throw new Error("Missing parser response");
    return reply.value;
  } catch (cause) {
    if (cause instanceof ConvertError || cause instanceof GroveIndexError) throw cause;
    throw new GroveIndexError("decode_failed", "Conversion sandbox failed", { cause });
  }
}
export function detectInSandbox(bytes: Uint8Array, name: string) {
  return parse<string>(bytes, { op: "detect", name });
}
export function readTextInSandbox(name: string, bytes: Uint8Array, mediaType: string) {
  return parse<CanonicalDocument>(bytes, { op: "text", name, mediaType });
}
const builtins = defaultRegistry().list();
// GroveConvert 0.3 shares one accepts array per hosted factory, even for custom IDs.
const mistral = mistralOcrConverter({ keyEnv: "UNUSED" });
const vision = visionConverter({ keyEnv: "UNUSED", route: "openrouter", model: "unused" });

function hostedEstimator(c: Converter): Hosted | undefined {
  const model = c.options?.model;
  if (typeof model !== "string") return;
  if (c.accepts === mistral.accepts) return { model };
  const route = c.options?.route;
  if (c.accepts === vision.accepts && (route === "openrouter" || route === "vercel-ai-gateway"))
    return { model, route };
}

async function injected<T>(
  bytes: Uint8Array,
  name: string,
  c: Converter,
  finish: (input: ConverterInput, forecast: Estimate, extension: Extension) => Promise<T>,
  keepAssets = false,
) {
  const { id, revision, leavesMachine, accepts } = c;
  const extension = { id, revision, leavesMachine, accepts };
  const prepared = await parse<Prepared>(bytes, {
    op: "prepare",
    name,
    extension,
    hosted: hostedEstimator(c),
  });
  const input: ConverterInput = {
    bytes: new Uint8Array(bytes),
    name,
    mediaType: prepared.mediaType,
    hints: {},
    depth: 0,
    limits: { ...defaultLimits },
  };
  if (keepAssets) input.keepAssets = true;
  const { timeoutMs } = defaultLimits;
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () =>
        reject(
          new ConvertError("input_refused", `Conversion took longer than ${timeoutMs} ms`, {
            limit: "timeoutMs",
          }),
        ),
      timeoutMs,
    );
  });
  try {
    const forecast = prepared.forecast ?? (await Promise.race([c.estimate(input), timeout]));
    return await Promise.race([finish(input, forecast, extension), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

export function estimateInSandbox(bytes: Uint8Array, name: string, converter: string | Converter) {
  if (typeof converter !== "string" && !builtins.includes(converter))
    return injected(bytes, name, converter, async (_, forecast) => forecast);
  return parse<Estimate>(bytes, {
    op: "estimate",
    name,
    converter: typeof converter === "string" ? converter : converter.id,
  });
}
export async function convertInSandbox(
  bytes: Uint8Array,
  name: string,
  converter: string | Converter,
): Promise<DocumentWithAssets> {
  if (typeof converter === "string" || builtins.includes(converter))
    return documentInSandbox(bytes, {
      op: "convert",
      name,
      converter: typeof converter === "string" ? converter : converter.id,
    });
  return injected(
    bytes,
    name,
    converter,
    async (input, forecast, extension) => {
      if (forecast.pagesExact && forecast.pages > defaultLimits.maxPages)
        throw new ConvertError("input_refused", "Too many pages", { limit: "maxPages" });
      if (converter.accepts === vision.accepts && input.mediaType === "application/pdf")
        throw new ConvertError(
          "unavailable",
          "Vision cannot render PDF pages separately from the vendor call",
        );
      const retained = new Map<string, Uint8Array>();
      let total = 0;
      function retain(assets: Map<string, Uint8Array>) {
        for (const [hash, data] of assets) {
          if (retained.has(hash)) continue;
          total += data.byteLength;
          if (total > defaultLimits.maxInflatedBytes)
            throw new ConvertError("input_refused", "Combined assets exceed the conversion limit", {
              limit: "maxInflatedBytes",
            });
          retained.set(hash, data);
        }
      }
      input.convertChild = async (child) => {
        const converted = await documentInSandbox(child.bytes, {
          op: "child",
          name: child.name ?? "",
          hints: child.hints,
        });
        retain(converted.assets);
        return converted.document;
      };
      const { assetBytes, ...result } = await converter.convert(input);
      const assets: Assets = Array.from(assetBytes ?? [], ([hash, data]) => [
        hash,
        Buffer.from(data).toString("base64"),
      ]);
      const done = await documentInSandbox(bytes, {
        op: "finish",
        name,
        extension,
        forecast,
        result,
        assets,
      });
      retain(done.assets);
      return { document: done.document, assets: retained };
    },
    true,
  );
}
async function documentInSandbox(bytes: Uint8Array, request: Request): Promise<DocumentWithAssets> {
  const { document, assets } = await parse<{
    document: CanonicalDocument;
    assets: Assets;
  }>(bytes, request);
  const result = new Map<string, Uint8Array>();
  for (const [hash, encoded] of assets) {
    const data = Buffer.from(encoded, "base64");
    if (sha256Hex(data) !== hash)
      throw new GroveIndexError("decode_failed", "Invalid conversion asset");
    result.set(hash, data);
  }
  return { document, assets: result };
}
