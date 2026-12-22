/**
 * Where files reach GroveConvert. It reads them, or refuses them; nothing here or beyond tries another
 * way. A server parses files in the sandbox and Markdown sent as text in a worker thread; everything
 * else parses in this process.
 */
import { extname } from "node:path";
import { sha256Hex } from "./source.ts";
import {
  convert,
  ConvertError,
  defaultLimits,
  defaultRegistry,
  detectMediaType,
  estimate,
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
import { inServer, nodeRuntime, runSandbox } from "./sandbox.ts";

const ext = extname(import.meta.filename);

let modules: ReturnType<typeof nodeRuntime> | undefined;
type Assets = [string, string][];
type Prepared = { mediaType: string; forecast?: Estimate };
type Hosted = { model: string; route?: VisionRoute };
type Extension = Pick<Converter, "id" | "revision" | "leavesMachine" | "retention" | "accepts">;
export type Request = { name: string } & (
  | { op: "detect" }
  | { op: "convert"; converter?: string; hints?: Hints }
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
        runtime: (modules ??= nodeRuntime(
          ["parser-worker", "errors"],
          ["@clockgrove/groveconvert"],
        )),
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
function detectInSandbox(bytes: Uint8Array, name: string) {
  return parse<string>(bytes, { op: "detect", name });
}
const builtins = defaultRegistry().list();
// GroveConvert shares one accepts array per hosted factory, even for custom IDs.
const mistral = mistralOcrConverter({ retention: "provider-terms", keyEnv: "UNUSED" });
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
  const { id, revision, leavesMachine, retention, accepts } = c;
  const extension = { id, revision, leavesMachine, retention, accepts };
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

function estimateInSandbox(bytes: Uint8Array, name: string, converter: Converter) {
  if (!builtins.includes(converter))
    return injected(bytes, name, converter, async (_, forecast) => forecast);
  return parse<Estimate>(bytes, {
    op: "estimate",
    name,
    converter: converter.id,
  });
}
async function convertInSandbox(
  bytes: Uint8Array,
  name: string,
  { converter, hints }: { converter?: Converter; hints?: Hints } = {},
): Promise<DocumentWithAssets> {
  if (converter === undefined || builtins.includes(converter))
    return documentInSandbox(bytes, {
      op: "convert",
      name,
      ...(converter && { converter: converter.id }),
      ...(hints && { hints }),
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

/** The media type of a file's bytes; the name decides only among text formats. */
export function detectFile(bytes: Uint8Array, name: string): Promise<string> {
  return inServer() ? detectInSandbox(bytes, name) : detectMediaType(bytes, name);
}

/** What converting a file with this converter takes, without converting it. */
export function estimateFile(
  bytes: Uint8Array,
  name: string,
  converter: Converter,
): Promise<Estimate> {
  return inServer()
    ? estimateInSandbox(bytes, name, converter)
    : estimate(bytes, { name, converter: converter.id, converters: extra(converter) });
}

/** A file's bytes as a canonical document, by `converter` or GroveConvert's own choice. */
export function convertFile(
  bytes: Uint8Array,
  { name = "", hints, converter }: { name?: string; hints?: Hints; converter?: Converter } = {},
): Promise<DocumentWithAssets> {
  if (inServer()) return convertInSandbox(bytes, name, { converter, hints });
  return convert(bytes, {
    name,
    assets: true,
    ...(hints && { hints }),
    ...(converter && { converter: converter.id, converters: extra(converter) }),
  });
}

/**
 * Markdown a caller sends as text. Only GroveConvert's Markdown converter reads it, in a worker
 * thread with limits. A server uses no sandbox for it: the server splits the same text in its own
 * process anyway, and one that cannot start a sandbox could take no notes at all.
 */
export const convertMarkdown = (markdown: string): Promise<DocumentWithAssets> =>
  convert(new Uint8Array(Buffer.from(markdown, "utf8")), {
    assets: true,
    converter: "markdown",
    hints: { mediaType: "text/markdown", encoding: "utf-8" },
  });

const extra = (c: Converter): Converter[] => (builtins.includes(c) ? [] : [c]);
