import { readFile } from "node:fs/promises";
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
  parsed.hash = "";
  return parsed.href;
}

function invalid(where: string, value: string): GroveIndexError {
  return new GroveIndexError("invalid_input", `${where} is not an http(s) URL: ${value}`, {
    hint: "List one absolute http or https URL per line.",
    details: { where, value },
  });
}

function dedupe(items: ListedUrl[]): ListedUrl[] {
  const seen = new Set<string>();
  const out: ListedUrl[] = [];
  for (const item of items) {
    if (seen.has(item.url)) continue;
    seen.add(item.url);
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

function decode(value: string): string {
  const cdata = /^<!\[CDATA\[([\s\S]*?)\]\]>$/.exec(value.trim());
  if (cdata) return (cdata[1] ?? "").trim();
  return value
    .replace(/&#x([0-9a-f]+);/gi, (_, hex: string) =>
      String.fromCodePoint(Number.parseInt(hex, 16)),
    )
    .replace(/&#(\d+);/g, (_, dec: string) => String.fromCodePoint(Number.parseInt(dec, 10)))
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&")
    .trim();
}

function tag(block: string, name: string): string | undefined {
  const match = new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`).exec(block);
  if (!match) return undefined;
  const value = decode(match[1] ?? "");
  return value === "" ? undefined : value;
}

function entries(xml: string, name: string): { loc: string; lastmod?: string }[] {
  const out: { loc: string; lastmod?: string }[] = [];
  for (const match of xml.matchAll(
    new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`, "g"),
  )) {
    const loc = tag(match[1] ?? "", "loc");
    if (loc === undefined) continue;
    const lastmod = tag(match[1] ?? "", "lastmod");
    out.push(lastmod === undefined ? { loc } : { loc, lastmod });
  }
  return out;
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

/** The pages a sitemap lists: a urlset's <url> entries with <loc> and <lastmod>; a sitemapindex's child sitemaps are read one level deep (a child that is itself an index adds nothing). No page is fetched and no link followed. */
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
  const xml = await fetchSitemap(start, doFetch);
  if (/<sitemapindex[\s>]/.test(xml)) {
    const items: ListedUrl[] = [];
    for (const child of entries(xml, "sitemap")) {
      const childXml = await fetchSitemap(normalise(child.loc, "A sitemap entry"), doFetch);
      if (/<sitemapindex[\s>]/.test(childXml)) continue;
      items.push(...toListed(entries(childXml, "url")));
    }
    return dedupe(items);
  }
  return dedupe(toListed(entries(xml, "url")));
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
