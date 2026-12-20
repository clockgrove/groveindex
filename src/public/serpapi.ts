import { createHash } from "node:crypto";
import { GroveIndexError } from "../errors.ts";
import {
  credentialMissing,
  PUBLIC_USER_AGENT,
  type PublicCandidate,
  type PublicProvider,
  type PublicSearchRequest,
  providerFetch,
} from "./provider.ts";

export interface SerpApiOptions {
  /** default process.env */
  env?: NodeJS.ProcessEnv;
  /** default env.GIDX_SERPAPI_URL ?? "https://serpapi.com" */
  baseUrl?: string;
}

interface SerpApiImage {
  position?: number | null;
  thumbnail?: string | null;
  original?: string | null;
  title?: string | null;
  link?: string | null;
  source?: string | null;
}

const VARIABLE = "SERPAPI_API_KEY";

const text = (v: string | null | undefined): string | undefined => (v ? v : undefined);

function hostname(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return url;
  }
}

function toCandidate(item: SerpApiImage): PublicCandidate | undefined {
  const landing = text(item.link);
  if (!landing) return undefined;
  const original = text(item.original);
  const title = item.title ?? "";
  const source = text(item.source) ?? hostname(landing);
  const candidate: PublicCandidate = {
    id: createHash("sha256")
      .update(`${landing}\n${original ?? ""}`)
      .digest("hex")
      .slice(0, 32),
    title,
    landing,
    licence: "unknown",
    attribution: `"${title}" from ${source} (${landing}), found by SerpApi Google Images; licence unknown`,
  };
  if (original) candidate.url = original;
  const thumbnail = text(item.thumbnail);
  if (thumbnail) candidate.thumbnail = thumbnail;
  return candidate;
}

/**
 * SerpApi's Google Images engine, paid and keyed by SERPAPI_API_KEY. It reports no licence, so
 * every hit is "unknown"; a request that asks only for other licences makes no call and finds nothing.
 */
export function serpapiProvider(o: SerpApiOptions = {}): PublicProvider {
  const env = o.env ?? process.env;
  let base = o.baseUrl ?? env.GIDX_SERPAPI_URL ?? "https://serpapi.com";
  while (base.endsWith("/")) base = base.slice(0, -1);
  const key = env[VARIABLE];

  return {
    id: "serpapi",
    paid: true,
    credential: { variable: VARIABLE, present: Boolean(key) },
    rules: {
      cache: "query",
      hotlink: false,
      save: true,
      note: "SerpApi Google Images reports no licence: a saved hit keeps licence unknown, and the source page decides reuse. Each call is billed.",
    },
    async search(request: PublicSearchRequest, ctx) {
      if (!key) throw credentialMissing("serpapi", VARIABLE);
      if (request.licences && !request.licences.includes("unknown")) return [];
      const params = new URLSearchParams({
        engine: "google_images",
        q: request.words,
        api_key: key,
        safe: "active",
      });
      const res = await providerFetch(ctx, "search", `${base}/search.json?${params}`, {
        headers: { Accept: "application/json", "User-Agent": PUBLIC_USER_AGENT },
      });
      const body = (await res.json()) as { images_results?: SerpApiImage[] };
      const out: PublicCandidate[] = [];
      for (const item of (body.images_results ?? []).slice(0, request.limit)) {
        const c = toCandidate(item);
        if (c) out.push(c);
      }
      return out;
    },
    async thumbnail(candidate, ctx) {
      if (!candidate.thumbnail) {
        throw new GroveIndexError("invalid_input", `candidate ${candidate.id} has no thumbnail`);
      }
      const res = await providerFetch(ctx, "thumbnail", candidate.thumbnail, {
        headers: { "User-Agent": PUBLIC_USER_AGENT },
      });
      return new Uint8Array(await res.arrayBuffer());
    },
  };
}
