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
  /** The MediaWiki API endpoint; defaults to env.GROVEINDEX_COMMONS_URL, then Wikimedia Commons. */
  apiUrl?: string;
}

interface MetaValue {
  value?: unknown;
}
interface ImageInfo {
  thumburl?: string;
  url?: string;
  duration?: number;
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
  save: true,
  hotlink: true,
  note: "Wikimedia Commons images and videos may be linked directly from upload.wikimedia.org with attribution as the licence asks; thumbnails and video posters are fetched for one query and never kept.",
};

const NAMED: Record<string, string> = {
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  amp: "&",
  nbsp: "\u00a0",
};

const codePoint = (n: number): string | undefined =>
  Number.isInteger(n) && n > 0 && n <= 0x10ffff && (n < 0xd800 || n > 0xdfff)
    ? String.fromCodePoint(n)
    : undefined;

/** Decodes named, decimal and hexadecimal character references in one pass, so "&amp;lt;" stays "&lt;". */
const decode = (text: string): string =>
  text.replace(/&(#[0-9]{1,7}|#[xX][0-9a-fA-F]{1,6}|[a-zA-Z]{2,6});/g, (whole, ref: string) => {
    if (ref.startsWith("#x") || ref.startsWith("#X")) {
      return codePoint(Number.parseInt(ref.slice(2), 16)) ?? whole;
    }
    if (ref.startsWith("#")) return codePoint(Number.parseInt(ref.slice(1), 10)) ?? whole;
    return NAMED[ref] ?? whole;
  });

/** Elements whose edges separate words: each becomes a space. */
const BREAKS = new Set(
  "address article aside blockquote br caption dd div dl dt figcaption figure footer h1 h2 h3 h4 h5 h6 header hr li ol p pre section table tbody td tfoot th thead tr ul".split(
    " ",
  ),
);
const VOID = new Set("area base br col embed hr img input link meta source track wbr".split(" "));
const TAG = /<(\/?)([a-zA-Z][a-zA-Z0-9-]*)((?:[\s/][^<>]*)?)>/g;
const STYLE = /\bstyle\s*=\s*("[^"]*"|'[^']*')/i;
const hidden = (attrs: string): boolean =>
  /\bdisplay\s*:\s*none\b/i.test(STYLE.exec(attrs)?.[1] ?? "");

/**
 * Drops elements hidden with `display: none` (Commons' Wikidata `title QS:`/`label QS:` blocks)
 * and turns `<br>` and block edges into spaces, leaving the visible text.
 */
const visible = (html: string): string => {
  const open: { name: string; hidden: boolean }[] = [];
  let out = "";
  let at = 0;
  for (const m of html.matchAll(TAG)) {
    if (!open.some((e) => e.hidden)) out += html.slice(at, m.index);
    at = m.index + m[0].length;
    const [, close, rawName, attrs = ""] = m;
    const name = (rawName as string).toLowerCase();
    if (BREAKS.has(name)) out += " ";
    if (close) {
      const i = open.findLastIndex((e) => e.name === name);
      if (i >= 0) open.length = i;
    } else if (!VOID.has(name) && !attrs.trimEnd().endsWith("/")) {
      open.push({ name, hidden: hidden(attrs) });
    }
  }
  if (!open.some((e) => e.hidden)) out += html.slice(at);
  return out;
};

/**
 * Commons metadata values are HTML fragments; this makes plain text, never HTML.
 * Hidden elements go, word-separating tags become spaces, any tag left is removed until none
 * is, then character references are decoded once.
 */
export const plain = (html: string): string => {
  let text = visible(html);
  for (let previous = ""; previous !== text; ) {
    previous = text;
    text = text.replace(/<[^<>]*>/g, "");
  }
  return decode(text.replace(/[<>]/g, "")).replace(/\s+/g, " ").trim();
};

export function commonsProvider(o: CommonsOptions = {}): PublicProvider {
  const env = o.env ?? process.env;
  const apiUrl =
    o.apiUrl ?? env.GROVEINDEX_COMMONS_URL ?? "https://commons.wikimedia.org/w/api.php";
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

  const toCandidate = (page: Page, video: boolean): PublicCandidate | undefined => {
    const info = page.imageinfo?.[0];
    if (!info?.descriptionurl) return undefined;
    const title =
      plain(meta(info, "ObjectName") ?? "") ||
      (page.title ?? String(page.pageid)).replace(/^File:/, "").replace(/\.[^.]+$/, "");
    const { licence, version } = normaliseLicence(meta(info, "License"));
    const creator = plain(meta(info, "Artist") ?? "") || undefined;
    const description = plain(meta(info, "ImageDescription") ?? "") || undefined;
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
      ...(video &&
      typeof info.duration === "number" &&
      Number.isFinite(info.duration) &&
      info.duration > 0
        ? { duration: info.duration }
        : {}),
      landing: info.descriptionurl,
      licence,
      ...(version ? { licenceVersion: version } : {}),
      ...(licenceUrl ? { licenceUrl } : {}),
      ...(creator ? { creator } : {}),
      ...(description ? { description } : {}),
      attribution,
    };
  };

  return {
    id: "commons",
    paid: false,
    rules: RULES,
    media: ["image", "video"],
    search(request, ctx: PublicContext) {
      const video = request.media === "video";
      const params = new URLSearchParams({
        action: "query",
        format: "json",
        formatversion: "2",
        generator: "search",
        gsrsearch: `${request.words} filetype:${video ? "video" : "bitmap"}`,
        gsrnamespace: "6",
        gsrlimit: String(Math.min(request.limit, 50)),
        prop: "imageinfo",
        iiprop: video ? "url|size|mime|extmetadata" : "url|extmetadata",
        iiurlwidth: "320",
        iiextmetadatafilter:
          "ObjectName|LicenseShortName|License|LicenseUrl|Artist|Credit|AttributionRequired|ImageDescription",
      });
      return serial(async () => {
        const response = await providerFetch(ctx, "search", `${apiUrl}?${params}`, { headers });
        const body = (await response.json()) as {
          query?: { pages?: Page[] };
          error?: { code?: string; info?: string };
        };
        // MediaWiki reports many failures (maxlag, ratelimited, internal errors) with HTTP 200.
        if (body.error) {
          const { code, info } = body.error;
          throw new GroveIndexError(
            "remote_failed",
            `search failed: ${info ?? code ?? "MediaWiki API error"}`,
            { details: { code: code ?? null } },
          );
        }
        const pages = [...(body.query?.pages ?? [])].sort(
          (a, b) => (a.index ?? 0) - (b.index ?? 0),
        );
        let candidates = pages.flatMap((p) => toCandidate(p, video) ?? []);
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
