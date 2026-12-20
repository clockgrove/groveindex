import { GroveIndexError } from "../../errors.ts";
import { HttpStatusError, type RouteFactory } from "../route.ts";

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

/**
 * The official twelvelabs-js client (Embed API v2). It calls the global fetch, so this
 * route ignores an injected `ctx.fetch`. The key and base URL are passed explicitly,
 * which keeps the SDK from falling back to TWELVE_LABS_API_KEY or TWELVELABS_BASE_URL
 * (only its `TwelveLabs` wrapper reads those, and it is not used). The SDK's default
 * retries stay on. A clip's several segment vectors are averaged into one (an
 * assumption: the mean of the segments stands for the whole clip).
 */
export const twelvelabs: RouteFactory = (ctx) => ({
  async embed(kind, items) {
    if (items.length !== 1) {
      throw new GroveIndexError("invalid_input", "twelvelabs embeds one input per request");
    }
    const { TwelvelabsApiClient } = await import("twelvelabs-js");
    const client = new TwelvelabsApiClient({ apiKey: ctx.key, baseUrl: ctx.baseURL });
    const item = items[0] as string | Uint8Array;
    const source = () => ({
      mediaSource: { base64String: Buffer.from(item as Uint8Array).toString("base64") },
    });
    const base = { modelName: "marengo3.0" as const };
    const request =
      kind === "text"
        ? { ...base, inputType: "text" as const, text: { inputText: item as string } }
        : kind === "image"
          ? { ...base, inputType: "image" as const, image: source() }
          : kind === "audio"
            ? { ...base, inputType: "audio" as const, audio: source() }
            : { ...base, inputType: "video" as const, video: source() };
    let data: { embedding: number[] }[];
    try {
      data = (await client.embed.v2.create({ ...request, modelName: ctx.model as "marengo3.0" }))
        .data;
    } catch (e) {
      const err = e as FernError;
      if (err.statusCode === 429) throw new HttpStatusError(429, err.rawResponse?.headers ?? {});
      throw e;
    }
    const vectors = data.map((d) => d.embedding).filter((v) => v.length > 0);
    if (vectors.length === 0) {
      throw new GroveIndexError("invalid_input", `twelvelabs returned no ${kind} embedding`);
    }
    return [vectors.length === 1 ? (vectors[0] as number[]) : mean(vectors)];
  },
});
