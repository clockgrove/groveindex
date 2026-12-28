import { GroveIndexError } from "../errors.ts";
import {
  acceptsSiteLicence,
  credentialMissing,
  PUBLIC_USER_AGENT,
  type PublicCandidate,
  type PublicProvider,
  providerFetch,
} from "./provider.ts";

export interface PexelsOptions {
  /** default process.env */
  env?: NodeJS.ProcessEnv;
  /** default env.GROVEINDEX_PEXELS_URL ?? "https://api.pexels.com" */
  baseUrl?: string;
}

interface PexelsPhoto {
  id?: number | string;
  url?: string;
  photographer?: string;
  photographer_url?: string;
  alt?: string | null;
  src?: { original?: string; small?: string; tiny?: string };
}

const BACKLINK = "https://www.pexels.com";

function toCandidate(p: PexelsPhoto): PublicCandidate | undefined {
  if (p.id === undefined || !p.url) return undefined;
  const id = String(p.id);
  const name = p.photographer || undefined;
  let attribution = name ? `Photo by ${name}` : "Photo";
  if (p.photographer_url) attribution += ` (${p.photographer_url})`;
  attribution += ` on Pexels (${BACKLINK})`;
  const c: PublicCandidate = {
    id,
    title: p.alt || id,
    landing: p.url,
    licence: "pexels",
    licenceUrl: "https://www.pexels.com/license/",
    attribution,
    backlink: BACKLINK,
  };
  if (p.src?.original) c.url = p.src.original;
  const thumb = p.src?.tiny ?? p.src?.small;
  if (thumb) c.thumbnail = thumb;
  if (name) c.creator = name;
  if (p.alt) c.description = p.alt;
  return c;
}

/** Pexels, keyed by PEXELS_API_KEY. All its photos share the Pexels licence, so a request that excludes "pexels" is answered with no hits and no request. */
export function pexelsProvider(o: PexelsOptions = {}): PublicProvider {
  const env = o.env ?? process.env;
  let base = o.baseUrl ?? env.GROVEINDEX_PEXELS_URL ?? "https://api.pexels.com";
  while (base.endsWith("/")) base = base.slice(0, -1);
  const variable = "PEXELS_API_KEY";
  const key = env[variable] || undefined;

  return {
    id: "pexels",
    paid: false,
    credential: { variable, present: Boolean(key) },
    rules: {
      cache: "query",
      save: true,
      hotlink: true,
      note: "Pexels image URLs may be hotlinked as returned. Show a link back to Pexels and credit the photographer.",
    },
    plan(request) {
      return acceptsSiteLicence(request, "pexels") ? 1 : 0;
    },
    async search(request, ctx) {
      if (!key) throw credentialMissing("pexels", variable);
      if (!acceptsSiteLicence(request, "pexels")) return [];
      const params = new URLSearchParams({
        query: request.words,
        per_page: String(Math.min(request.limit, 80)),
      });
      const res = await providerFetch(ctx, "search", `${base}/v1/search?${params}`, {
        headers: { Authorization: key, "User-Agent": PUBLIC_USER_AGENT },
      });
      const body = (await res.json()) as { photos?: PexelsPhoto[] };
      const out: PublicCandidate[] = [];
      for (const p of body.photos ?? []) {
        const c = toCandidate(p);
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
