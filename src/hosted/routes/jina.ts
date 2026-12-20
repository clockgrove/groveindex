import { GroveIndexError } from "../../errors.ts";
import { HttpStatusError, type RouteContext, type RouteFactory } from "../route.ts";

const MAX_RETRIES = 2;
const MAX_WAIT_MS = 30_000;
const DEFAULT_WAIT_MS = 1_000;

export type Sleep = (ms: number) => Promise<void>;
const realSleep: Sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function waitMs(res: Response): number {
  const s = Number(res.headers.get("retry-after"));
  if (res.headers.get("retry-after") === null || !Number.isFinite(s) || s < 0) {
    return DEFAULT_WAIT_MS;
  }
  return Math.min(Math.round(s * 1000), MAX_WAIT_MS);
}

async function post(ctx: RouteContext, body: unknown, sleep: Sleep): Promise<Response> {
  for (let attempt = 0; ; attempt++) {
    const res = await ctx.fetch(`${ctx.baseURL.replace(/\/+$/, "")}/embeddings`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${ctx.key}` },
      body: JSON.stringify(body),
    });
    if (res.ok) return res;
    if (res.status === 429 && attempt < MAX_RETRIES) {
      const wait = waitMs(res);
      await res.text().catch(() => "");
      await sleep(wait);
      continue;
    }
    throw await HttpStatusError.from(res);
  }
}

/** The Jina route over plain fetch; at most two bounded retries on 429, then the 429 reaches the core. */
export function jinaRoute(sleep: Sleep): RouteFactory {
  return (ctx) => ({
    async embed(kind, items) {
      if (kind !== "text" && kind !== "image") {
        throw new GroveIndexError("invalid_input", `jina does not embed ${kind}`);
      }
      const input = items.map((item) =>
        kind === "text"
          ? { text: item as string }
          : { image: Buffer.from(item as Uint8Array).toString("base64") },
      );
      const body: Record<string, unknown> = {
        model: ctx.model,
        input,
        dimensions: ctx.dimension,
      };
      if (ctx.model.startsWith("jina-embeddings-v4")) body.task = "text-matching";
      const res = await post(ctx, body, sleep);
      const json = (await res.json()) as { data?: { embedding: number[]; index?: number }[] };
      const data = json.data;
      if (!Array.isArray(data) || data.length !== items.length) {
        throw new GroveIndexError("invalid_input", "jina returned an unexpected number of vectors");
      }
      return [...data].sort((a, b) => (a.index ?? 0) - (b.index ?? 0)).map((d) => d.embedding);
    },
  });
}

export const jina: RouteFactory = jinaRoute(realSleep);
