import { readFileSync } from "node:fs";
import {
  convert,
  ConvertError,
  estimate,
  detectMediaType,
  defaultLimits,
  mistralOcrConverter,
  visionConverter,
  type Converter,
  type ConvertOptions,
} from "@clockgrove/groveconvert";
import { GroveIndexError } from "./errors.ts";
import { convert as readText } from "./canonical.ts";
import type { Request } from "./parser.ts";

async function run(request: Request) {
  const bytes = new Uint8Array(readFileSync("/input.mp4"));
  const { name } = request;
  if (request.op === "detect") return detectMediaType(bytes, name);
  if (request.op === "text") return readText(name, bytes, request.mediaType);
  if (request.op === "estimate") return estimate(bytes, { name, converter: request.converter });
  let options: ConvertOptions;
  if (request.op === "child") {
    options = {
      name,
      hints: request.hints,
      limits: { maxAttachmentDepth: defaultLimits.maxAttachmentDepth - 1 },
    };
  } else if (request.op === "convert") {
    options = { name, converter: request.converter };
  } else {
    // GroveConvert invokes this adapter only after detection and ZIP preflight.
    const adapter: Converter = {
      ...request.extension,
      deterministic: true,
      paid: false,
      available: async () => true,
      async estimate(input) {
        if (request.op === "finish") return request.forecast;
        const { hosted } = request;
        if (hosted) {
          const { model, route } = hosted;
          const estimator = route
            ? visionConverter({ route, model, keyEnv: "UNUSED" })
            : mistralOcrConverter({ retention: "provider-terms", model, keyEnv: "UNUSED" });
          return estimator.estimate(input);
        }
        return {
          mediaType: input.mediaType,
          bytes: input.bytes.length,
          pages: 1,
          pagesExact: false,
        };
      },
      async convert() {
        if (request.op !== "finish") throw new Error("Missing conversion result");
        return {
          ...request.result,
          assetBytes: new Map(
            request.assets.map(([hash, data]) => [hash, Buffer.from(data, "base64")]),
          ),
        };
      },
    };
    options = { name, converter: adapter.id, converters: [adapter] };
    if (request.op === "prepare") {
      const forecast = await estimate(bytes, options);
      return { mediaType: forecast.mediaType, forecast: request.hosted ? forecast : undefined };
    }
  }
  const { document, assets } = await convert(bytes, { ...options, assets: true });
  return {
    document,
    assets: Array.from(assets, ([hash, data]) => [hash, Buffer.from(data).toString("base64")]),
  };
}

try {
  const value = await run(JSON.parse(readFileSync(0, "utf8")));
  process.stdout.write(JSON.stringify({ value }));
} catch (e) {
  if (!(e instanceof ConvertError || e instanceof GroveIndexError)) throw e;
  process.stdout.write(
    JSON.stringify({
      error: {
        kind: e instanceof ConvertError ? "convert" : "index",
        code: e.code,
        message: e.message,
        details: e.details,
      },
    }),
  );
}
