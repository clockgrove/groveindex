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

export interface BraveOptions {
  /** default process.env */
  env?: NodeJS.ProcessEnv;
  /** default env.GIDX_BRAVE_URL ?? "https://api.search.brave.com" */
  baseUrl?: string;
}

interface BraveResult {
  title?: string | null;
  url?: string | null;
  source?: string | null;
  thumbnail?: { src?: string | null } | null;
  properties?: { url?: string | null } | null;
}

const VARIABLE = "BRAVE_SEARCH_API_KEY";

const text = (v: string | null | undefined): string | undefined => (v ? v : undefined);

function hostname(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return url;
  }
}

function toCandidate(item: BraveResult): PublicCandidate | undefined {
  const landing = text(item.url);
  if (!landing) return undefined;
  const image = text(item.properties?.url);
  const title = item.title ?? "";
  const source = text(item.source) ?? hostname(landing);
  const candidate: PublicCandidate = {
    id: createHash("sha256")
      .update(`${landing}\n${image ?? ""}`)
      .digest("hex")
      .slice(0, 32),
    title,
    landing,
    licence: "unknown",
    attribution: `"${title}" from ${source} (${landing}), found by Brave Search; licence unknown`,
  };
  if (image) candidate.url = image;
  const thumbnail = text(item.thumbnail?.src);
  if (thumbnail) candidate.thumbnail = thumbnail;
  return candidate;
}

/**
 * Brave Search image search, paid and keyed by BRAVE_SEARCH_API_KEY. It reports no licence, so
 * every hit is "unknown"; a request that asks only for other licences makes no call and finds nothing.
 */
export function braveProvider(o: BraveOptions = {}): PublicProvider {
  const env = o.env ?? process.env;
  let base = o.baseUrl ?? env.GIDX_BRAVE_URL ?? "https://api.search.brave.com";
  while (base.endsWith("/")) base = base.slice(0, -1);
  const key = env[VARIABLE];

  return {
    id: "brave",
    paid: true,
    credential: { variable: VARIABLE, present: Boolean(key) },
    rules: {
      cache: "query",
      hotlink: false,
      save: false,
      note: "Brave stores nothing beyond the query: its results, thumbnails and vectors live for that query only, and a Brave hit may not be saved. Each call is billed. Licence is unknown; the source page decides reuse.",
    },
    async search(request: PublicSearchRequest, ctx) {
      if (!key) throw credentialMissing("brave", VARIABLE);
      if (request.licences && !request.licences.includes("unknown")) return [];
      const params = new URLSearchParams({
        q: request.words,
        count: String(Math.min(request.limit, 200)),
        safesearch: "strict",
      });
      const res = await providerFetch(ctx, "search", `${base}/res/v1/images/search?${params}`, {
        headers: {
          "X-Subscription-Token": key,
          Accept: "application/json",
          "User-Agent": PUBLIC_USER_AGENT,
        },
      });
      const body = (await res.json()) as { results?: BraveResult[] };
      const out: PublicCandidate[] = [];
      for (const item of body.results ?? []) {
        const c = toCandidate(item);
        if (c) out.push(c);
      }
      return out.slice(0, request.limit);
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
