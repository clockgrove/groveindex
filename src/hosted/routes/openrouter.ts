import { retryLimited } from "./retry.ts";
import type { EmbedderInput } from "../../embedder.ts";
import { GroveIndexError } from "../../errors.ts";
import { catalogModel, openrouterProvider } from "../catalog.ts";
import { audioMime, imageMime, videoMime } from "../media.ts";
import { loadPeer } from "../peer.ts";
import { HttpStatusError, type RouteFactory, type RouteUsage } from "../route.ts";

/** OpenRouter's `format` for each container `audioMime` and `videoMime` recognise. */
const FORMAT: Record<string, string> = {
  "audio/wav": "wav",
  "audio/mpeg": "mp3",
  "audio/aac": "aac",
  "audio/flac": "flac",
  "audio/ogg": "ogg",
  "audio/mp4": "m4a",
  "video/mp4": "mp4",
  "video/quicktime": "mov",
  "video/webm": "webm",
};

function part(kind: EmbedderInput, bytes: Uint8Array) {
  const data = Buffer.from(bytes).toString("base64");
  if (kind === "image") {
    return {
      type: "image_url" as const,
      imageUrl: { url: `data:${imageMime(bytes)};base64,${data}` },
    };
  }
  // Unrecognised bytes are refused as unsupported_media, as on every other route.
  const media = { data, format: FORMAT[kind === "audio" ? audioMime(bytes) : videoMime(bytes)] };
  return kind === "audio"
    ? { type: "input_audio" as const, inputAudio: media }
    : { type: "input_video" as const, inputVideo: media };
}

/** The SDK's error carries the status and the raw response's headers; a route hands them over as a status error. */
function statusError(err: unknown): never {
  const e = err as { statusCode?: number; headers?: Headers; message?: string };
  if (typeof e?.statusCode !== "number") throw err;
  throw new HttpStatusError(e.statusCode, e.headers ?? {}, e.message);
}

export async function openrouterClient(key: string, serverURL: string, fetcher: typeof fetch) {
  const sdk = await loadPeer<typeof import("@openrouter/sdk")>("@openrouter/sdk");
  // Explicit empty globals and a silent logger keep OPENROUTER_* variables out of the request and the log.
  return new sdk.OpenRouter({
    apiKey: key,
    serverURL,
    httpClient: new sdk.HTTPClient({ fetcher }),
    httpReferer: "",
    appTitle: "",
    appCategories: "",
    debugLogger: { group() {}, groupEnd() {}, log() {} },
  });
}

export const openrouter: RouteFactory = (ctx) => {
  const info = catalogModel("openrouter", ctx.vendor, ctx.model);
  const resizable = (info?.allowedDims.length ?? 0) !== 1;
  const pinned = ctx.provider ?? openrouterProvider(ctx.vendor, ctx.model, ctx.retention);
  if (pinned === undefined) {
    throw new GroveIndexError("invalid_input", `give provider for ${ctx.vendor}/${ctx.model}`);
  }
  const client = openrouterClient(ctx.key, ctx.baseUrl, ctx.fetch);
  return {
    async embed(kind, items) {
      // OpenRouter's embeddings API takes no document pages; no OpenRouter model lists them.
      if (kind === "document") {
        throw new GroveIndexError("invalid_input", "the openrouter route takes no documents");
      }
      const input =
        kind === "text"
          ? (items as string[])
          : (items as Uint8Array[]).map((b) => ({ content: [part(kind, b)] }));
      const c = await client;
      const res = await retryLimited(() =>
        c.embeddings
          .generate({
            requestBody: {
              model: `${ctx.vendor}/${ctx.model}`,
              input,
              encodingFormat: "float",
              ...(resizable ? { dimensions: ctx.dimension } : {}),
              provider: {
                only: [pinned],
                allowFallbacks: false,
                ...(ctx.retention === "zero" ? { zdr: true } : {}),
                ...(ctx.dataCollection === "deny" ? { dataCollection: "deny" as const } : {}),
              },
            },
          })
          .catch(statusError),
      );
      if (typeof res === "string") {
        throw new GroveIndexError("remote_failed", "openrouter returned a body that is not JSON");
      }
      const data = [...res.data].sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
      const vectors = data.map((d) => {
        if (typeof d.embedding === "string") {
          throw new GroveIndexError("remote_failed", "openrouter returned encoded vectors");
        }
        return d.embedding;
      });
      const usage: RouteUsage = {};
      if (res.usage?.promptTokens !== undefined) usage.promptTokens = res.usage.promptTokens;
      if (res.usage?.cost !== undefined) {
        usage.cost = res.usage.cost;
        if (Number.isFinite(res.usage.cost)) ctx.record?.({ usd: res.usage.cost });
      }
      if (res.usage?.isByok !== undefined) usage.isByok = res.usage.isByok;
      return { vectors, usage };
    },
  };
};
