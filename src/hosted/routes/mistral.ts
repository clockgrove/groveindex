import { GroveIndexError } from "../../errors.ts";
import { catalogModel, resizable } from "../catalog.ts";
import { imageMime } from "../media.ts";
import { loadPeer } from "../peer.ts";
import { HttpStatusError, type RouteFactory } from "../route.ts";
import { MAX_RETRIES, realSleep, type Sleep, waitMs } from "./retry.ts";

interface SdkError {
  statusCode?: number;
  headers?: Headers;
}

/**
 * The Mistral route through the official `@mistralai/mistralai` client, which covers POST /v1/embeddings
 * (https://docs.mistral.ai/api/endpoint/embeddings). The request is EmbeddingRequest and the response
 * EmbeddingResponse in https://docs.mistral.ai/openapi.yaml: `input` is strings, or for the multimodal
 * model also `{type: "image_url", image_url: "data:<mime>;base64,..."}` chunks (the SDK's `imageUrl`).
 * The API reference has no video input for embeddings, so none is offered. Only fixed-size models
 * omit `output_dimension`. The key and server are passed explicitly, the SDK's own retries are off, and it reaches the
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
      const { HTTPClient, Mistral } =
        await loadPeer<typeof import("@mistralai/mistralai")>("@mistralai/mistralai");
      // The SDK appends `v1/embeddings` to its server URL; the configured base already names the
      // API root (the default is https://api.mistral.ai/v1), so its own path is kept as given and
      // only `/embeddings` follows it, whatever that path is.
      const base = ctx.baseUrl.replace(/\/+$/, "");
      const server = new URL(base).origin;
      const toBase = (url: string) =>
        url.startsWith(`${server}/v1/`) ? `${base}/${url.slice(server.length + 4)}` : url;
      const client = new Mistral({
        apiKey: ctx.key,
        serverURL: server,
        httpClient: new HTTPClient({
          fetcher: async (input, init) => {
            if (!(input instanceof Request)) return ctx.fetch(toBase(String(input)), init);
            const body = input.body === null ? undefined : await input.text();
            return ctx.fetch(toBase(input.url), {
              method: input.method,
              headers: input.headers,
              signal: input.signal,
              ...(body === undefined ? {} : { body }),
            });
          },
        }),
        retryConfig: { strategy: "none" },
      });
      const outputDimension = resizable(catalogModel("mistral", ctx.vendor, ctx.model))
        ? ctx.dimension
        : undefined;
      for (let attempt = 0; ; attempt++) {
        let res: Awaited<ReturnType<typeof client.embeddings.create>>;
        try {
          res = await client.embeddings.create({ model: ctx.model, inputs, outputDimension });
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
