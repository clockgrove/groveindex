import { GroveIndexError } from "../../errors.ts";
import { imageMime } from "../media.ts";
import { HttpStatusError, type RouteFactory } from "../route.ts";
import type { Sleep } from "./jina.ts";

const MAX_RETRIES = 2;
const MAX_WAIT_MS = 30_000;
const DEFAULT_WAIT_MS = 1_000;

const realSleep: Sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function waitMs(headers: Headers | undefined): number {
  const raw = headers?.get("retry-after") ?? null;
  const s = Number(raw);
  if (raw === null || !Number.isFinite(s) || s < 0) return DEFAULT_WAIT_MS;
  return Math.min(Math.round(s * 1000), MAX_WAIT_MS);
}

interface SdkError {
  statusCode?: number;
  headers?: Headers;
}

/**
 * The Mistral route through the official `@mistralai/mistralai` client, which covers POST /v1/embeddings
 * (https://docs.mistral.ai/api/endpoint/embeddings). The request is EmbeddingRequest and the response
 * EmbeddingResponse in https://docs.mistral.ai/openapi.yaml: `input` is strings, or for the multimodal
 * model also `{type: "image_url", image_url: "data:<mime>;base64,..."}` chunks (the SDK's `imageUrl`).
 * The API reference has no video input for embeddings, so none is offered; `output_dimension` is not
 * sent. The key and server are passed explicitly, the SDK's own retries are off, and it reaches the
 * network only through `ctx.fetch`, so MISTRAL_API_KEY is never used. At most two bounded retries
 * on 429, then the 429 reaches the core.
 */
export function mistralRoute(sleep: Sleep): RouteFactory {
  return (ctx) => ({
    async embed(kind, items) {
      const takes = ctx.inputs ?? ["text"];
      if ((kind !== "text" && kind !== "image") || !takes.includes(kind)) {
        throw new GroveIndexError("invalid_input", `${ctx.model} does not embed ${kind}`);
      }
      const inputs =
        kind === "text"
          ? (items as string[])
          : (items as Uint8Array[]).map((bytes) => ({
              type: "image_url" as const,
              imageUrl: `data:${imageMime(bytes)};base64,${Buffer.from(bytes).toString("base64")}`,
            }));
      const { HTTPClient, Mistral } = await import("@mistralai/mistralai");
      const client = new Mistral({
        apiKey: ctx.key,
        serverURL: ctx.baseURL.replace(/\/+$/, "").replace(/\/v1$/, ""),
        httpClient: new HTTPClient({
          fetcher: async (input, init) => {
            if (!(input instanceof Request)) return ctx.fetch(input, init);
            const body = input.body === null ? undefined : await input.text();
            return ctx.fetch(input.url, {
              method: input.method,
              headers: input.headers,
              signal: input.signal,
              ...(body === undefined ? {} : { body }),
            });
          },
        }),
        retryConfig: { strategy: "none" },
      });
      for (let attempt = 0; ; attempt++) {
        let res: Awaited<ReturnType<typeof client.embeddings.create>>;
        try {
          res = await client.embeddings.create({ model: ctx.model, inputs });
        } catch (e) {
          const err = e as SdkError;
          if (err.statusCode !== 429) throw e;
          if (attempt < MAX_RETRIES) {
            await sleep(waitMs(err.headers));
            continue;
          }
          throw new HttpStatusError(429, err.headers ?? {});
        }
        const data = res.data;
        if (!Array.isArray(data) || data.length !== items.length) {
          throw new GroveIndexError(
            "invalid_input",
            "mistral returned an unexpected number of vectors",
          );
        }
        for (const d of data) {
          if (!Array.isArray(d?.embedding) || !d.embedding.every((x) => typeof x === "number")) {
            throw new GroveIndexError(
              "invalid_input",
              "mistral returned a vector that is not numbers",
            );
          }
        }
        const { promptTokens, totalTokens } = res.usage ?? {};
        const billedUnits: Record<string, number> = {};
        if (typeof promptTokens === "number") billedUnits.promptTokens = promptTokens;
        if (typeof totalTokens === "number") billedUnits.totalTokens = totalTokens;
        ctx.record?.({ billedUnits });
        return [...data]
          .sort((a, b) => (a.index ?? 0) - (b.index ?? 0))
          .map((d) => d.embedding as number[]);
      }
    },
  });
}

export const mistral: RouteFactory = mistralRoute(realSleep);
