import { readFile } from "node:fs/promises";
import { Parser } from "htmlparser2";
import { GroveIndexError } from "../errors.ts";
import { WEB_USER_AGENT } from "./robots.ts";

/** A page URL as listed, with the sitemap's lastmod when it gave one. */
export interface ListedUrl {
  url: string;
  lastmod?: string;
}

function normalise(value: string, where: string): string {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw invalid(where, value);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") throw invalid(where, value);
  // The fragment is kept: on a hash-routed site it names the page, so two fragments are two pages.
  return parsed.href;
}

function invalid(where: string, value: string): GroveIndexError {
  return new GroveIndexError("invalid_input", `${where} is not an http(s) URL: ${value}`, {
    hint: "List one absolute http or https URL per line.",
    details: { where, value },
  });
}

// RFC 3986 §6.2.2. Compare escapes once and keep the original href for capture and document IDs.
function comparisonKey(url: string): string {
  return url.replace(/%(?:[0-9a-f]{2})?/gi, (escape) => {
    // Mark a literal percent so adjacent decoded characters cannot form a new escape.
    if (escape === "%") return "%!";
    const char = String.fromCharCode(Number.parseInt(escape.slice(1), 16));
    return /^[A-Za-z0-9._~-]$/.test(char) ? char : escape.toUpperCase();
  });
}

function dedupe(items: ListedUrl[]): ListedUrl[] {
  const seen = new Set<string>();
  const out: ListedUrl[] = [];
  for (const item of items) {
    const key = comparisonKey(item.url);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  return out;
}

/** The URLs a URL file's text holds: one http(s) URL per line; blank lines and lines starting with # are skipped; any other line is invalid_input naming its line number. */
export function parseUrlList(text: string): ListedUrl[] {
  const items: ListedUrl[] = [];
  text.split(/\r\n|\r|\n/).forEach((raw, index) => {
    const line = raw.trim();
    if (line === "" || line.startsWith("#")) return;
    items.push({ url: normalise(line, `Line ${index + 1}`) });
  });
  return dedupe(items);
}

export async function readUrlFile(path: string): Promise<ListedUrl[]> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (cause) {
    throw new GroveIndexError("invalid_input", `Cannot read the URL file ${path}`, {
      hint: "Check that the path exists and is readable.",
      details: { path },
      cause,
    });
  }
  return parseUrlList(text);
}

interface Sitemap {
  /** The root element's local name: `urlset`, `sitemapindex`, or anything else for a document that is no sitemap. */
  root: string | undefined;
  entries: { loc: string; lastmod?: string }[];
}

/** A sitemap read with htmlparser2 in XML mode: comments are skipped, CDATA and entities decoded, and a namespace prefix (`<sm:url>`) ignored, and only a `<loc>`/`<lastmod>` directly inside a `<url>`/`<sitemap>` read. */
function parseSitemap(xml: string): Sitemap {
  const local = (name: string) => (name.split(":").pop() ?? name).toLowerCase();
  let root: string | undefined;
  let entry: { loc?: string; lastmod?: string } | undefined;
  let field: "loc" | "lastmod" | undefined;
  let text = "";
  let depth = 0;
  const entries: { loc: string; lastmod?: string }[] = [];
  const parser = new Parser(
    {
      onopentag(raw) {
        const name = local(raw);
        depth++;
        if (root === undefined) {
          root = name;
          return;
        }
        // Only the root's <url>/<sitemap> children and their own <loc>/<lastmod> count: an
        // extension's nested <image:loc> or <video:loc> names no page.
        if (depth === 2 && (name === "url" || name === "sitemap")) entry = {};
        else if (entry !== undefined && depth === 3 && (name === "loc" || name === "lastmod")) {
          field = name;
          text = "";
        }
      },
      ontext(value) {
        if (field !== undefined) text += value;
      },
      onclosetag(raw) {
        const name = local(raw);
        const at = depth;
        depth--;
        if (entry !== undefined && field !== undefined && at === 3 && name === field) {
          const value = text.trim();
          if (value !== "") entry[field] = value;
          field = undefined;
        } else if (entry !== undefined && at === 2 && (name === "url" || name === "sitemap")) {
          if (entry.loc !== undefined) {
            entries.push(
              entry.lastmod === undefined
                ? { loc: entry.loc }
                : { loc: entry.loc, lastmod: entry.lastmod },
            );
          }
          entry = undefined;
        }
      },
    },
    { xmlMode: true, decodeEntities: true, recognizeCDATA: true },
  );
  parser.write(xml);
  parser.end();
  return { root, entries };
}

function notSitemap(url: string, root: string | undefined): GroveIndexError {
  return new GroveIndexError("invalid_input", `${url} is not a sitemap`, {
    hint: "A sitemap's root element is <urlset> or <sitemapindex>.",
    details: { sitemap: url, root: root ?? null },
  });
}

async function fetchSitemap(url: string, doFetch: typeof fetch): Promise<string> {
  const refuse = (status: number | undefined, cause?: unknown) =>
    new GroveIndexError("invalid_input", `Cannot read the sitemap ${url}`, {
      hint: "Check the sitemap URL.",
      details: { sitemap: url, status },
      cause,
    });
  let response: Response;
  try {
    response = await doFetch(url, {
      headers: { "User-Agent": WEB_USER_AGENT },
      redirect: "follow",
    });
  } catch (cause) {
    throw refuse(undefined, cause);
  }
  if (!response.ok) {
    await response.body?.cancel();
    throw refuse(response.status);
  }
  return response.text();
}

/** The pages a sitemap lists: a urlset's <url> entries with <loc> and <lastmod>; a sitemapindex's child sitemaps are read one level deep (a child that is itself an index adds nothing). A document whose root is neither is invalid_input. No page is fetched and no link followed. */
export async function readSitemap(
  url: string,
  options: { fetch?: typeof fetch } = {},
): Promise<ListedUrl[]> {
  const doFetch = options.fetch ?? fetch;
  const start = normalise(url, "The sitemap");
  const toListed = (list: { loc: string; lastmod?: string }[]): ListedUrl[] =>
    list.map((e) =>
      e.lastmod === undefined
        ? { url: normalise(e.loc, "A sitemap entry") }
        : { url: normalise(e.loc, "A sitemap entry"), lastmod: e.lastmod },
    );
  const top = parseSitemap(await fetchSitemap(start, doFetch));
  if (top.root === "sitemapindex") {
    const items: ListedUrl[] = [];
    for (const child of top.entries) {
      const childUrl = normalise(child.loc, "A sitemap entry");
      const sub = parseSitemap(await fetchSitemap(childUrl, doFetch));
      if (sub.root === "sitemapindex") continue;
      if (sub.root !== "urlset") throw notSitemap(childUrl, sub.root);
      items.push(...toListed(sub.entries));
    }
    return dedupe(items);
  }
  if (top.root !== "urlset") throw notSitemap(start, top.root);
  return dedupe(toListed(top.entries));
}

/** Every URL of the given list, URL file and sitemap, in that order, each once (the first occurrence wins). None given → invalid_input. */
export async function listWeb(o: {
  urls?: string[];
  urlFile?: string;
  sitemap?: string;
  fetch?: typeof fetch;
}): Promise<ListedUrl[]> {
  if ((o.urls?.length ?? 0) === 0 && o.urlFile === undefined && o.sitemap === undefined) {
    throw new GroveIndexError("invalid_input", "A web source needs URLs, a URL file or a sitemap", {
      hint: "Give at least one of urls, a URL file or a sitemap.",
    });
  }
  const items: ListedUrl[] = (o.urls ?? []).map((u) => ({ url: normalise(u, "A URL") }));
  if (o.urlFile !== undefined) items.push(...(await readUrlFile(o.urlFile)));
  if (o.sitemap !== undefined) {
    items.push(...(await readSitemap(o.sitemap, o.fetch === undefined ? {} : { fetch: o.fetch })));
  }
  return dedupe(items);
}
