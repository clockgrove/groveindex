import { GroveIndexError } from "../errors.ts";
import {
  acceptsSiteLicence,
  credentialMissing,
  PUBLIC_USER_AGENT,
  type PublicCandidate,
  type PublicProvider,
  providerFetch,
} from "./provider.ts";

export interface UnsplashOptions {
  /** default process.env */
  env?: NodeJS.ProcessEnv;
  /** default env.GROVEINDEX_UNSPLASH_URL ?? "https://api.unsplash.com" */
  baseUrl?: string;
}

interface UnsplashPhoto {
  id?: string;
  description?: string | null;
  alt_description?: string | null;
  urls?: { regular?: string; small?: string; thumb?: string };
  links?: { html?: string; download_location?: string };
  user?: { name?: string; links?: { html?: string } };
}

const REFERRAL = "utm_source=groveindex&utm_medium=referral";
const HOME = `https://unsplash.com/?${REFERRAL}`;

function toCandidate(p: UnsplashPhoto): PublicCandidate | undefined {
  if (!p.id || !p.links?.html) return undefined;
  const name = p.user?.name || undefined;
  const profile = p.user?.links?.html ? `${p.user.links.html}?${REFERRAL}` : undefined;
  let attribution = name ? `Photo by ${name}` : "Photo";
  if (profile) attribution += ` (${profile})`;
  attribution += ` on Unsplash (${HOME})`;
  const description = p.description || p.alt_description || undefined;
  const c: PublicCandidate = {
    id: p.id,
    title: p.alt_description || p.description || p.id,
    landing: p.links.html,
    licence: "unsplash",
    licenceUrl: "https://unsplash.com/license",
    attribution,
    backlink: HOME,
  };
  if (p.urls?.regular) c.url = p.urls.regular;
  const thumb = p.urls?.thumb ?? p.urls?.small;
  if (thumb) c.thumbnail = thumb;
  if (name) c.creator = name;
  if (description) c.description = description;
  if (p.links.download_location) c.downloadLocation = p.links.download_location;
  return c;
}

/** Unsplash, keyed by UNSPLASH_ACCESS_KEY. All its photos share the Unsplash licence, so a request that excludes "unsplash" is answered with no hits and no request. */
export function unsplashProvider(o: UnsplashOptions = {}): PublicProvider {
  const env = o.env ?? process.env;
  let base = o.baseUrl ?? env.GROVEINDEX_UNSPLASH_URL ?? "https://api.unsplash.com";
  while (base.endsWith("/")) base = base.slice(0, -1);
  const variable = "UNSPLASH_ACCESS_KEY";
  const key = env[variable] || undefined;
  const headers = (k: string) => ({
    Authorization: `Client-ID ${k}`,
    "Accept-Version": "v1",
    "User-Agent": PUBLIC_USER_AGENT,
  });

  return {
    id: "unsplash",
    paid: false,
    credential: { variable, present: Boolean(key) },
    rules: {
      cache: "query",
      save: true,
      hotlink: true,
      note: "Unsplash image URLs are hotlinked as returned; saving a photo calls its download_location. Credit the photographer and Unsplash with the referral links.",
    },
    plan(request) {
      return acceptsSiteLicence(request, "unsplash") ? 1 : 0;
    },
    async search(request, ctx) {
      if (!key) throw credentialMissing("unsplash", variable);
      if (!acceptsSiteLicence(request, "unsplash")) return [];
      const params = new URLSearchParams({
        query: request.words,
        per_page: String(Math.min(request.limit, 30)),
      });
      const res = await providerFetch(ctx, "search", `${base}/search/photos?${params}`, {
        headers: headers(key),
      });
      const body = (await res.json()) as { results?: UnsplashPhoto[] };
      const out: PublicCandidate[] = [];
      for (const p of body.results ?? []) {
        const c = toCandidate(p);
        if (c) out.push(c);
      }
      return out;
    },
    async save(hit, ctx) {
      if (!hit.downloadLocation) {
        throw new GroveIndexError("invalid_input", `hit ${hit.id} has no downloadLocation`);
      }
      if (!key) throw credentialMissing("unsplash", variable);
      await providerFetch(ctx, "track", hit.downloadLocation, { headers: headers(key) });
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
