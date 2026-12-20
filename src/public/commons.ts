import { GroveIndexError } from "../errors.ts";
import {
  PUBLIC_USER_AGENT,
  type PublicCandidate,
  type PublicContext,
  type PublicProvider,
  type PublicRules,
  normaliseLicence,
  providerFetch,
} from "./provider.ts";

export interface CommonsOptions {
  /** Defaults to process.env. */
  env?: NodeJS.ProcessEnv;
  /** The MediaWiki API endpoint; defaults to env.GIDX_COMMONS_URL, then Wikimedia Commons. */
  apiUrl?: string;
}

interface MetaValue {
  value?: unknown;
}
interface ImageInfo {
  thumburl?: string;
  url?: string;
  descriptionurl?: string;
  extmetadata?: Record<string, MetaValue | undefined>;
}
interface Page {
  pageid: number;
  title?: string;
  index?: number;
  imageinfo?: ImageInfo[];
}

const RULES: PublicRules = {
  cache: "query",
  hotlink: true,
  note: "Wikimedia Commons files may be linked directly from upload.wikimedia.org with attribution as the licence asks; thumbnails are fetched for one query and never kept.",
};

const ENTITIES: Record<string, string> = {
  "&lt;": "<",
  "&gt;": ">",
  "&quot;": '"',
  "&#39;": "'",
  "&amp;": "&",
};

/** Commons metadata values are HTML fragments. */
const plain = (html: string): string =>
  html
    .replace(/<[^>]*>/g, "")
    .replace(/&(?:lt|gt|quot|#39|amp);/g, (e) => ENTITIES[e] ?? e)
    .replace(/\s+/g, " ")
    .trim();

export function commonsProvider(o: CommonsOptions = {}): PublicProvider {
  const env = o.env ?? process.env;
  const apiUrl = o.apiUrl ?? env.GIDX_COMMONS_URL ?? "https://commons.wikimedia.org/w/api.php";
  const headers = { "User-Agent": PUBLIC_USER_AGENT, "Api-User-Agent": PUBLIC_USER_AGENT };

  // Wikimedia asks for serial requests: every call joins this one chain.
  let tail: Promise<unknown> = Promise.resolve();
  const serial = <T>(job: () => Promise<T>): Promise<T> => {
    const run = tail.then(job);
    tail = run.catch(() => undefined);
    return run;
  };

  const meta = (info: ImageInfo, key: string): string | undefined => {
    const v = info.extmetadata?.[key]?.value;
    return typeof v === "string" && v !== "" ? v : undefined;
  };

  const toCandidate = (page: Page): PublicCandidate | undefined => {
    const info = page.imageinfo?.[0];
    if (!info?.descriptionurl) return undefined;
    const title =
      plain(meta(info, "ObjectName") ?? "") ||
      (page.title ?? String(page.pageid)).replace(/^File:/, "").replace(/\.[^.]+$/, "");
    const { licence, version } = normaliseLicence(meta(info, "License"));
    const creator = plain(meta(info, "Artist") ?? "") || undefined;
    const shortName = meta(info, "LicenseShortName");
    const licenceUrl = meta(info, "LicenseUrl");
    const attribution = `"${title}"${creator ? ` by ${creator}` : ""}${
      shortName ? ` (${shortName})` : ""
    }, via Wikimedia Commons`;
    return {
      id: String(page.pageid),
      title,
      ...(info.url ? { url: info.url } : {}),
      ...(info.thumburl ? { thumbnail: info.thumburl } : {}),
      landing: info.descriptionurl,
      licence,
      ...(version ? { licenceVersion: version } : {}),
      ...(licenceUrl ? { licenceUrl } : {}),
      ...(creator ? { creator } : {}),
      attribution,
    };
  };

  return {
    id: "commons",
    paid: false,
    rules: RULES,
    search(request, ctx: PublicContext) {
      const params = new URLSearchParams({
        action: "query",
        format: "json",
        formatversion: "2",
        generator: "search",
        gsrsearch: `${request.words} filetype:bitmap`,
        gsrnamespace: "6",
        gsrlimit: String(Math.min(request.limit, 50)),
        prop: "imageinfo",
        iiprop: "url|extmetadata",
        iiurlwidth: "320",
        iiextmetadatafilter:
          "ObjectName|LicenseShortName|License|LicenseUrl|Artist|Credit|AttributionRequired",
      });
      return serial(async () => {
        const response = await providerFetch(ctx, "search", `${apiUrl}?${params}`, { headers });
        const body = (await response.json()) as { query?: { pages?: Page[] } };
        const pages = [...(body.query?.pages ?? [])].sort(
          (a, b) => (a.index ?? 0) - (b.index ?? 0),
        );
        let candidates = pages.flatMap((p) => toCandidate(p) ?? []);
        const wanted = request.licences;
        if (wanted) candidates = candidates.filter((c) => wanted.includes(c.licence));
        return candidates.slice(0, request.limit);
      });
    },
    thumbnail(candidate, ctx) {
      const url = candidate.thumbnail;
      if (!url) {
        return Promise.reject(
          new GroveIndexError("invalid_input", `candidate ${candidate.id} has no thumbnail`),
        );
      }
      return serial(async () => {
        const response = await providerFetch(ctx, "thumbnail", url, { headers });
        return new Uint8Array(await response.arrayBuffer());
      });
    },
  };
}
