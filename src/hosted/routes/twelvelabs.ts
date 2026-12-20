import type { EmbedderInput } from "../../embedder.ts";
import { GroveIndexError } from "../../errors.ts";
import { PEERS } from "../peer.ts";
import { HttpStatusError, type RouteFactory, type RouteJobStatus } from "../route.ts";

function mean(vectors: number[][]): number[] {
  const out = new Array<number>(vectors[0]?.length ?? 0).fill(0);
  for (const v of vectors)
    for (let i = 0; i < out.length; i++) out[i] = (out[i] ?? 0) + (v[i] ?? 0);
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

async function loadSdk(): Promise<typeof import("twelvelabs-js")> {
  try {
    return await import("twelvelabs-js");
  } catch {
    throw new GroveIndexError(
      "invalid_input",
      "the twelvelabs route needs the optional peer twelvelabs-js",
      {
        hint: `install twelvelabs-js@${PEERS["twelvelabs-js"]} beside GroveIndex`,
      },
    );
  }
}

/**
 * The official twelvelabs-js client (Embed API v2). It calls the global fetch, so this
 * route ignores an injected `ctx.fetch`. The key and base URL are passed explicitly,
 * which keeps the SDK from falling back to TWELVE_LABS_API_KEY or TWELVELABS_BASE_URL
 * (only its `TwelveLabs` wrapper reads those, and it is not used). The SDK's default
 * retries stay on. Synchronous calls embed text and query examples (marengo3.5 takes only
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
      const { TwelvelabsApiClient } = await loadSdk();
      const client = new TwelvelabsApiClient({ apiKey: ctx.key, baseUrl: ctx.baseURL });
      const item = items[0] as string | Uint8Array;
      let request: Parameters<typeof client.embed.v2.create>[0];
      if (ctx.model === "marengo3.5") {
        request = {
          inputType: "multi_input",
          modelName: "marengo3.5",
          multiInput:
            kind === "text"
              ? { inputText: item as string }
              : { mediaSources: [{ mediaType: kind, base64String: base64(item) }] },
        };
      } else {
        const source = () => ({ mediaSource: { base64String: base64(item) } });
        const base = { modelName: "marengo3.0" as const };
        request =
          kind === "text"
            ? { ...base, inputType: "text", text: { inputText: item as string } }
            : kind === "image"
              ? { ...base, inputType: "image", image: source() }
              : kind === "audio"
                ? { ...base, inputType: "audio", audio: source() }
                : { ...base, inputType: "video", video: source() };
      }
      let data: { embedding: number[] }[];
      try {
        data = (await client.embed.v2.create(request)).data;
      } catch (e) {
        rethrow(e);
      }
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
        const { TwelvelabsApiClient } = await loadSdk();
        const client = new TwelvelabsApiClient({ apiKey: ctx.key, baseUrl: ctx.baseURL });
        const input = {
          mediaSource: { base64String: base64(media) },
          embeddingScope: kind === "image" ? ["asset" as const] : ["clip" as const],
        };
        const modelName = ctx.model as "marengo3.0" | "marengo3.5";
        try {
          return (await client.embed.v2.tasks.create({ inputType: kind, modelName, [kind]: input }))
            .id;
        } catch (e) {
          rethrow(e);
        }
      },
      async poll(job: string): Promise<RouteJobStatus> {
        const { TwelvelabsApiClient } = await loadSdk();
        const client = new TwelvelabsApiClient({ apiKey: ctx.key, baseUrl: ctx.baseURL });
        let task: Awaited<ReturnType<typeof client.embed.v2.tasks.retrieve>>;
        try {
          task = await client.embed.v2.tasks.retrieve(job);
        } catch (e) {
          rethrow(e);
        }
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
