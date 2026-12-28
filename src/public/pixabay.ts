import { GroveIndexError } from "../errors.ts";
import {
  acceptsSiteLicence,
  credentialMissing,
  PUBLIC_USER_AGENT,
  type PublicCandidate,
  type PublicProvider,
  type PublicSearchRequest,
  providerFetch,
} from "./provider.ts";

const SITE_LICENCE = "pixabay";

export interface PixabayOptions {
  /** default process.env */
  env?: NodeJS.ProcessEnv;
  /** default env.GROVEINDEX_PIXABAY_URL ?? "https://pixabay.com" */
  baseUrl?: string;
  /** Milliseconds clock for the reply cache; default Date.now. */
  now?: () => number;
}

interface PixabayHit {
  id?: number | string;
  pageURL?: string;
  tags?: string;
  previewURL?: string;
  largeImageURL?: string;
  user_id?: number | string;
  user?: string;
}

const DAY_SECONDS = 86400;

function toCandidate(h: PixabayHit): PublicCandidate | undefined {
  if (h.id === undefined || !h.pageURL) return undefined;
  const id = String(h.id);
  const name = h.user || undefined;
  const profile =
    name && h.user_id !== undefined ? `https://pixabay.com/users/${name}-${h.user_id}/` : undefined;
  const c: PublicCandidate = {
    id,
    title: h.tags || id,
    landing: h.pageURL,
    licence: SITE_LICENCE,
    licenceUrl: "https://pixabay.com/service/license-summary/",
    attribution: `Image by ${name ?? "a Pixabay contributor"} from Pixabay (${h.pageURL})`,
    backlink: profile ?? h.pageURL,
  };
  if (h.largeImageURL) c.url = h.largeImageURL;
  if (h.previewURL) c.thumbnail = h.previewURL;
  if (name) c.creator = name;
  if (h.tags) c.description = h.tags;
  return c;
}

/** Pixabay, keyed by PIXABAY_API_KEY. Its terms ask that API replies be cached for 24 hours, so replies are kept in memory by request URL for that long. All its images share the Pixabay licence, so a request that excludes "pixabay" is answered with no hits and no request. */
export function pixabayProvider(o: PixabayOptions = {}): PublicProvider {
  const env = o.env ?? process.env;
  let base = o.baseUrl ?? env.GROVEINDEX_PIXABAY_URL ?? "https://pixabay.com";
  while (base.endsWith("/")) base = base.slice(0, -1);
  const now = o.now ?? Date.now;
  const variable = "PIXABAY_API_KEY";
  const key = env[variable] || undefined;
  const replies = new Map<string, { at: number; body: { hits?: PixabayHit[] } }>();

  const fresh = (url: string) => {
    const entry = replies.get(url);
    if (!entry) return undefined;
    if (now() - entry.at > DAY_SECONDS * 1000) {
      replies.delete(url);
      return undefined;
    }
    return entry;
  };
  const dropExpired = () => {
    for (const url of [...replies.keys()]) fresh(url);
  };
  const searchUrl = (request: PublicSearchRequest, k: string) => {
    const params = new URLSearchParams({
      key: k,
      q: request.words,
      image_type: "photo",
      per_page: String(Math.max(3, Math.min(request.limit, 200))),
    });
    return `${base}/api/?${params}`;
  };

  return {
    id: "pixabay",
    siteLicence: SITE_LICENCE,
    paid: false,
    credential: { variable, present: Boolean(key) },
    rules: {
      cache: { seconds: DAY_SECONDS },
      save: true,
      hotlink: false,
      note: "Pixabay API replies are cached for 24 hours. Its terms forbid permanent hotlinking: do not embed its image URLs; link the page and credit the contributor.",
    },
    plan(request) {
      if (!key || !acceptsSiteLicence(request, SITE_LICENCE)) return 0;
      return fresh(searchUrl(request, key)) ? 0 : 1;
    },
    async search(request, ctx) {
      if (!key) throw credentialMissing("pixabay", variable);
      if (!acceptsSiteLicence(request, SITE_LICENCE)) return [];
      const url = searchUrl(request, key);
      let entry = fresh(url);
      if (!entry) {
        const res = await providerFetch(ctx, "search", url, {
          headers: { "User-Agent": PUBLIC_USER_AGENT, Accept: "application/json" },
        });
        dropExpired();
        entry = { at: now(), body: (await res.json()) as { hits?: PixabayHit[] } };
        replies.set(url, entry);
      }
      const out: PublicCandidate[] = [];
      for (const h of entry.body.hits ?? []) {
        const c = toCandidate(h);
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
