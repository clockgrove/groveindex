import { SecretRemoval } from "./remove-secrets.ts";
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
import type { CanonicalDocument } from "@clockgrove/groveconvert";
import { checkCanonical } from "./canonical.ts";
import { cutDocument } from "./cut.ts";
import { GroveIndexError } from "./errors.ts";
import { measuredModel } from "./passages.ts";
import type { Request, CutRequest, TextLimit } from "./parser.ts";

/** The model of the text before: a process that reads many loads its tokenizer once. */
let last: { key: string; model: ReturnType<typeof measuredModel> } | undefined;
function loaded(spec: NonNullable<CutRequest["model"]>) {
  const key = JSON.stringify(spec);
  if (last?.key !== key) last = { key, model: measuredModel(spec) };
  return last.model;
}
const cut = async (document: CanonicalDocument, { id, model }: CutRequest) =>
  cutDocument(document, id, model && (await loaded(model)));

/** The bytes of a document's text and of its attachments'. */
const textBytes = ({ markdown, children = [] }: CanonicalDocument): number =>
  children.reduce((sum, child) => sum + textBytes(child), Buffer.byteLength(markdown));

export function checkText(document: CanonicalDocument, { id, limit }: TextLimit) {
  const size = textBytes(document);
  if (size > limit)
    throw new GroveIndexError(
      "payload_too_large",
      `The text of document "${id}" is ${size} bytes, over the limit of ${limit} bytes.`,
      { details: { id, size, limit } },
    );
}

export async function run(request: Request, bytes: Uint8Array) {
  const { name } = request;
  if (request.op === "detect") return detectMediaType(bytes, name, request.hints);
  if (request.op === "estimate") return estimate(bytes, { name, converter: request.converter });
  if (request.op === "canonical") {
    const document = checkCanonical(
      request.cut.id,
      JSON.parse(Buffer.from(bytes).toString("utf8")),
    );
    return { cut: await cut(document, request.cut) };
  }
  let options: ConvertOptions;
  if (request.op === "markdown") {
    options = {
      name,
      converter: "markdown",
      hints: { mediaType: "text/markdown", encoding: "utf-8" },
    };
  } else if (request.op === "child") {
    options = {
      name,
      hints: request.hints,
      limits: { maxAttachmentDepth: defaultLimits.maxAttachmentDepth - 1 },
    };
  } else if (request.op === "convert" || request.op === "text") {
    const { converter, hints } = request;
    options = { name, ...(converter && { converter }), ...(hints && { hints }) };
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
  if ((request.op === "convert" || request.op === "text") && request.most)
    checkText(document, request.most);
  const wanted = "cut" in request ? request.cut : undefined;
  return {
    document,
    assets: Array.from(assets, ([hash, data]) => [hash, Buffer.from(data).toString("base64")]),
    ...(wanted && {
      cut: await cut(
        wanted.removeSecrets ? new SecretRemoval().canonical(document) : document,
        wanted,
      ),
    }),
  };
}
