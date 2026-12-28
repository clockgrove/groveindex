import { retryLimited } from "./retry.ts";
import type { EmbedderInput } from "../../embedder.ts";
import { GroveIndexError } from "../../errors.ts";
import { catalogModel } from "../catalog.ts";
import { loadPeer } from "../peer.ts";
import {
  HttpStatusError,
  type RouteContext,
  type RouteFactory,
  type RouteJobStatus,
  unsupportedDimension,
} from "../route.ts";

function mean(vectors: number[][]): number[] {
  const out = new Array<number>(vectors[0]?.length ?? 0).fill(0);
  for (const v of vectors)
    for (let i = 0; i < out.length; i++) {
      const n = v[i];
      // Anything but a number stays visible to the check of every vector.
      out[i] = (out[i] ?? 0) + (typeof n === "number" ? n : Number.NaN);
    }
  return out.map((x) => x / vectors.length);
}

interface FernError {
  statusCode?: number;
  rawResponse?: { headers?: Headers | Record<string, string> };
}

function rethrow(e: unknown): never {
  const err = e as FernError;
  if (err.statusCode === 429) throw new HttpStatusError(429, err.rawResponse?.headers ?? {});
  throw e;
}

function request<T>(send: () => Promise<T>) {
  // The SDK ignores the headers. Keep its retries for 408 and server errors.
  return retryLimited(
    () => send().catch(rethrow),
    (error, attempt) => {
      const status = (error as FernError).statusCode;
      if (status === 408 || (status !== undefined && status >= 500)) {
        // Match the SDK's exponential backoff with 20% jitter.
        return 1000 * 2 ** attempt * (0.8 + 0.4 * Math.random());
      }
      return undefined;
    },
  );
}

const sdk = () => loadPeer<typeof import("twelvelabs-js")>("twelvelabs-js");

function modelName<T extends string>(ctx: RouteContext, supported: Record<string, T>): T {
  const { vendor, model, dimension } = ctx;
  // Marengo 3.0 rejects embeddingDimension. Only omit it for a known default width.
  if (catalogModel("twelvelabs", vendor, model)?.dims !== dimension) {
    throw unsupportedDimension("twelvelabs", ctx);
  }
  const name = Object.values(supported).find((name) => name === model);
  if (!name) throw new GroveIndexError("invalid_input", `unsupported TwelveLabs model: ${model}`);
  return name;
}

/**
 * The official twelvelabs-js client (Embed API v2). It calls the global fetch, so this
 * route ignores an injected `ctx.fetch`. The key and base URL are passed explicitly,
 * which keeps the SDK from falling back to TWELVE_LABS_API_KEY or TWELVELABS_BASE_URL
 * (only its `TwelveLabs` wrapper reads those, and it is not used). Synchronous calls embed text and
 * query examples (marengo3.5 takes only
 * `multi_input` there; a clip's several segment vectors are averaged, an assumption: the
 * mean of the segments stands for the whole clip). The inputs the catalog lists as jobs go
 * through asynchronous embed tasks, whose segment vectors are returned with their spans.
 */
export const twelvelabs: RouteFactory = (ctx) => {
  const base64 = (media: string | Uint8Array) =>
    Buffer.from(media as Uint8Array).toString("base64");
  return {
    async embed(kind, items) {
      if (items.length !== 1) {
        throw new GroveIndexError("invalid_input", "twelvelabs embeds one input per request");
      }
      const { TwelvelabsApi, TwelvelabsApiClient } = await sdk();
      const client = new TwelvelabsApiClient({ apiKey: ctx.key, baseUrl: ctx.baseUrl });
      const item = items[0] as string | Uint8Array;
      const payload: Parameters<typeof client.embed.v2.create>[0] = {
        inputType: "multi_input",
        modelName: modelName(ctx, TwelvelabsApi.embed.CreateEmbeddingsRequestModelName),
        multiInput:
          kind === "text"
            ? { inputText: item as string }
            : { mediaSources: [{ mediaType: kind, base64String: base64(item) }] },
      };
      const { data } = await request(() => client.embed.v2.create(payload, { maxRetries: 0 }));
      const vectors = data.map((d) => d.embedding).filter((v) => v.length > 0);
      if (vectors.length === 0) {
        throw new GroveIndexError("invalid_input", `twelvelabs returned no ${kind} embedding`);
      }
      return [vectors.length === 1 ? (vectors[0] as number[]) : mean(vectors)];
    },
    jobs: {
      async submit(kind: EmbedderInput, media: Uint8Array) {
        if (kind !== "audio" && kind !== "video" && kind !== "image") {
          throw new GroveIndexError("invalid_input", `twelvelabs embeds ${kind} synchronously`);
        }
        const { TwelvelabsApi, TwelvelabsApiClient } = await sdk();
        const client = new TwelvelabsApiClient({ apiKey: ctx.key, baseUrl: ctx.baseUrl });
        const input = {
          mediaSource: { base64String: base64(media) },
          embeddingScope: kind === "image" ? ["asset" as const] : ["clip" as const],
        };
        const task = await request(() =>
          client.embed.v2.tasks.create(
            {
              inputType: kind,
              modelName: modelName(
                ctx,
                TwelvelabsApi.embed.v2.CreateAsyncEmbeddingRequestModelName,
              ),
              [kind]: input,
            },
            { maxRetries: 0 },
          ),
        );
        return task.id;
      },
      async poll(job: string): Promise<RouteJobStatus> {
        const { TwelvelabsApiClient } = await sdk();
        const client = new TwelvelabsApiClient({ apiKey: ctx.key, baseUrl: ctx.baseUrl });
        const task = await request(() => client.embed.v2.tasks.retrieve(job, { maxRetries: 0 }));
        if (task.status === "processing") return { status: "processing" };
        if (task.status === "failed") {
          return { status: "failed", reason: task.error?.message ?? "the job failed" };
        }
        const segments = (task.data ?? [])
          .filter((d) => d.embedding.length > 0)
          .sort((a, b) => (a.startSec ?? 0) - (b.startSec ?? 0))
          .map((d) => ({
            ...(d.startSec === undefined ? {} : { startS: d.startSec }),
            ...(d.endSec === undefined ? {} : { endS: d.endSec }),
            vector: d.embedding,
          }));
        return { status: "ready", segments };
      },
    },
  };
};
