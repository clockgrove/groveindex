/**
 * Builds bench/media/manifest.json and ATTRIBUTION.md from sources.json: each clip is resolved
 * through Openverse or Wikimedia Commons, its licence checked, and its file downloaded to pin
 * sha256 and bytes. `node bench/media/build-manifest.ts [--sources f] [--manifest f]
 * [--attribution f] [--clips dir]`; `--find <sound|speech|video> <words...>` lists candidates.
 */
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  attribution,
  checkMediaManifest,
  MEDIA_FORMAT,
  MEDIA_KINDS,
  type MediaClip,
  type MediaKind,
  type MediaManifest,
  type MediaQuery,
} from "./manifest.ts";
import { fetchThrottled } from "./fetch.ts";

export type ClipSource = { id: string; kind: MediaKind } & (
  | { openverse: string }
  | { commons: string }
);

export interface MediaSources {
  clips: ClipSource[];
  queries: MediaQuery[];
}

type Licence = Pick<MediaClip, "license" | "licenseVersion" | "licenseUrl">;

const USER_AGENT = "groveindex-media-bench/1 (bench builder)";
const REQUEST_TIMEOUT_MS = 5 * 60_000;
const CC_URLS = { CC0: "https://creativecommons.org/publicdomain/zero/1.0/" };

const ccUrl = (license: MediaClip["license"], version: string): string =>
  license === "CC0" ? CC_URLS.CC0 : `https://creativecommons.org/licenses/by/${version}/`;

/** Openverse's licence slug and version, or undefined when the bench does not take it. */
export function openverseLicence(
  slug: unknown,
  version: unknown,
  url: unknown,
): Licence | undefined {
  if (slug === "cc0") return { license: "CC0", licenseVersion: "1.0", licenseUrl: CC_URLS.CC0 };
  if (slug !== "by" || typeof version !== "string" || version === "") return undefined;
  const licenseUrl = typeof url === "string" && url.startsWith("https://") ? url : undefined;
  return {
    license: "CC BY",
    licenseVersion: version,
    licenseUrl: licenseUrl ?? ccUrl("CC BY", version),
  };
}

/** Commons' LicenseShortName ("CC0 1.0", "CC BY 4.0"), or undefined for anything else, share-alike included. */
export function commonsLicence(shortName: unknown, url: unknown): Licence | undefined {
  if (typeof shortName !== "string") return undefined;
  const name = shortName.trim();
  const cc0 = /^CC0(?: 1\.0)?$/.test(name);
  const by = /^CC BY (\d+\.\d+)$/.exec(name);
  if (!cc0 && !by) return undefined;
  const license = cc0 ? "CC0" : "CC BY";
  const licenseVersion = cc0 ? "1.0" : by![1]!;
  const licenseUrl =
    typeof url === "string" && url.startsWith("https://") ? url : ccUrl(license, licenseVersion);
  return { license, licenseVersion, licenseUrl };
}

const sha256 = (b: Uint8Array): string => createHash("sha256").update(b).digest("hex");
const ENTITIES: Record<string, string> = {
  "&amp;": "&",
  "&quot;": '"',
  "&#39;": "'",
  "&#039;": "'",
  "&lt;": "<",
  "&gt;": ">",
};
/** Plain text of Commons' HTML metadata; entities are decoded in one pass, so "&amp;lt;" stays "&lt;". */
export const stripTags = (html: string): string =>
  html
    .replace(/<[^>]*>/g, " ")
    .replace(/&(?:amp|quot|#0?39|lt|gt);/g, (e) => ENTITIES[e] ?? e)
    .replace(/\s+/g, " ")
    .trim();
const round3 = (n: number): number => Math.round(n * 1000) / 1000;

/** A licence the bench does not take: `--find` skips these and reports every other failure. */
export class LicenceRefused extends Error {}

export interface FetchOptions {
  fetch?: typeof fetch;
  clipsDir?: string;
  /** Waits between throttled tries (fetchThrottled); replaced in tests. */
  sleep?: (ms: number) => Promise<void>;
}

/**
 * A throttled GET that refuses a non-ok answer; any failure is rethrown with `id` and the URL.
 * `userAgent` names the builder asking.
 */
export async function get(
  f: typeof fetch,
  id: string,
  url: string,
  sleep?: (ms: number) => Promise<void>,
  userAgent: string = USER_AGENT,
): Promise<Response> {
  try {
    const res = await fetchThrottled(f, url, {
      headers: { "User-Agent": userAgent },
      timeoutMs: REQUEST_TIMEOUT_MS,
      ...(sleep ? { sleep } : {}),
    });
    if (!res.ok) throw new Error(`answered ${res.status}`);
    return res;
  } catch (e) {
    throw new Error(`${id}: ${url} ${e instanceof Error ? e.message : String(e)}`);
  }
}

export type Json = Record<string, unknown>;
export const asObject = (v: unknown): Json =>
  typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Json) : {};

interface Described extends Licence {
  url: string;
  creator: string;
  title: string;
  landingUrl: string;
  durationS: number;
  foundVia: MediaClip["foundVia"];
}

type Sleep = FetchOptions["sleep"];

async function describeOpenverse(
  f: typeof fetch,
  id: string,
  uuid: string,
  sleep?: Sleep,
): Promise<Described> {
  const j = asObject(
    await (
      await get(f, id, `https://api.openverse.org/v1/audio/${encodeURIComponent(uuid)}/`, sleep)
    ).json(),
  );
  const licence = openverseLicence(j.license, j.license_version, j.license_url);
  if (!licence)
    throw new LicenceRefused(`${id}: licence ${String(j.license)} is neither CC0 nor CC BY`);
  return {
    ...licence,
    url: String(j.url),
    creator: String(j.creator ?? ""),
    title: String(j.title ?? ""),
    landingUrl: String(j.foreign_landing_url ?? ""),
    durationS: round3(Number(j.duration) / 1000),
    foundVia: "openverse",
  };
}

async function describeCommons(
  f: typeof fetch,
  id: string,
  title: string,
  sleep?: Sleep,
): Promise<Described> {
  const api = new URL("https://commons.wikimedia.org/w/api.php");
  for (const [k, v] of Object.entries({
    action: "query",
    format: "json",
    prop: "imageinfo",
    iiprop: "url|size|mediatype|extmetadata",
    iiextmetadatafilter: "LicenseShortName|LicenseUrl|Artist|ObjectName",
    titles: title,
  }))
    api.searchParams.set(k, v);
  const j = asObject(await (await get(f, id, api.href, sleep)).json());
  const page = asObject(Object.values(asObject(asObject(j.query).pages))[0]);
  const info = asObject(Array.isArray(page.imageinfo) ? page.imageinfo[0] : undefined);
  if (typeof info.url !== "string") throw new Error(`${id}: Commons has no file ${title}`);
  const meta = asObject(info.extmetadata);
  const value = (key: string): unknown => asObject(meta[key]).value;
  const licence = commonsLicence(value("LicenseShortName"), value("LicenseUrl"));
  if (!licence)
    throw new LicenceRefused(
      `${id}: licence ${String(value("LicenseShortName"))} is neither CC0 nor CC BY`,
    );
  const name = title.replace(/^File:/, "").replace(/\.[^.]+$/, "");
  return {
    ...licence,
    url: info.url,
    creator: stripTags(String(value("Artist") ?? "")),
    title: stripTags(String(value("ObjectName") ?? "")) || name,
    landingUrl: String(info.descriptionurl ?? ""),
    durationS: round3(Number(info.duration)),
    foundVia: "commons",
  };
}

/** Resolves one source to a manifest clip: licence checked, file downloaded, sha256 and bytes pinned. */
export async function resolveClip(source: ClipSource, o: FetchOptions = {}): Promise<MediaClip> {
  const f = o.fetch ?? fetch;
  const d =
    "openverse" in source
      ? await describeOpenverse(f, source.id, source.openverse, o.sleep)
      : await describeCommons(f, source.id, source.commons, o.sleep);
  const ext = /\.([A-Za-z0-9]+)$/.exec(new URL(d.url).pathname)?.[1]?.toLowerCase() ?? "";
  const file = `${source.id}.${ext}`;
  const body = new Uint8Array(await (await get(f, source.id, d.url, o.sleep)).arrayBuffer());
  if (o.clipsDir) {
    await mkdir(o.clipsDir, { recursive: true });
    await writeFile(join(o.clipsDir, file), body);
  }
  return {
    id: source.id,
    kind: source.kind,
    file,
    url: d.url,
    sha256: sha256(body),
    bytes: body.length,
    durationS: d.durationS,
    license: d.license,
    licenseVersion: d.licenseVersion,
    licenseUrl: d.licenseUrl,
    creator: d.creator,
    title: d.title,
    landingUrl: d.landingUrl,
    foundVia: d.foundVia,
  };
}

/** Resolves every source one at a time, in order, and throws listing every problem of the result. */
export async function buildMediaManifest(
  sources: MediaSources,
  o: FetchOptions = {},
): Promise<MediaManifest> {
  const clips: MediaClip[] = [];
  for (const source of sources.clips) clips.push(await resolveClip(source, o));
  const manifest: MediaManifest = { format: MEDIA_FORMAT, clips, queries: sources.queries };
  const problems = checkMediaManifest(manifest);
  if (problems.length > 0) throw new Error(`media manifest has problems:\n${problems.join("\n")}`);
  return manifest;
}

/** Lists CC0 and CC BY candidates; a candidate that could not be checked is reported on `warn`. */
export async function find(
  kind: string,
  words: string,
  o: {
    fetch?: typeof fetch;
    sleep?: Sleep;
    print?: (...parts: unknown[]) => void;
    warn?: (line: string) => void;
  } = {},
): Promise<void> {
  const f = o.fetch ?? fetch;
  const print = o.print ?? console.log;
  const warn = o.warn ?? console.error;
  if (!(MEDIA_KINDS as readonly string[]).includes(kind) || !words)
    throw new Error("usage: --find <sound|speech|video> <words...>");
  const json = async (url: string): Promise<Json> =>
    asObject(await (await get(f, "find", url, o.sleep)).json());
  if (kind === "sound") {
    const q = new URLSearchParams({
      q: words,
      license: "cc0,by",
      source: "wikimedia_audio",
      page_size: "20",
    });
    const found = (await json(`https://api.openverse.org/v1/audio/?${q}`)).results;
    for (const r of (Array.isArray(found) ? found : []).map(asObject))
      print(
        r.id,
        r.title,
        `${Number(r.duration) / 1000}s`,
        `${r.filesize}B`,
        r.license,
        r.license_version,
      );
    return;
  }
  const search = new URLSearchParams({
    action: "query",
    format: "json",
    list: "search",
    srnamespace: "6",
    srsearch: `filetype:${kind === "video" ? "video" : "audio"} ${words}`,
    srlimit: "20",
  });
  const hits = asObject(
    (await json(`https://commons.wikimedia.org/w/api.php?${search}`)).query,
  ).search;
  for (const hit of (Array.isArray(hits) ? hits : []).map(asObject)) {
    const title = String(hit.title);
    try {
      const d = await describeCommons(f, title, title, o.sleep);
      print(title, `${d.durationS}s`, `${d.license} ${d.licenseVersion}`, d.creator);
    } catch (e) {
      if (!(e instanceof LicenceRefused))
        warn(`${title}: not checked, ${e instanceof Error ? e.message : String(e)}`);
    }
  }
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const flag = (name: string, fallback: string): string => {
    const i = args.indexOf(name);
    return i >= 0 && args[i + 1] ? args[i + 1]! : fallback;
  };
  const here = import.meta.dirname;
  if (args[0] === "--find") await find(args[1] ?? "", args.slice(2).join(" "));
  else {
    const sources = JSON.parse(
      await readFile(flag("--sources", join(here, "sources.json")), "utf8"),
    );
    const manifest = await buildMediaManifest(sources as MediaSources, {
      clipsDir: flag("--clips", join(here, "..", ".cache", "media")),
    });
    await writeFile(
      flag("--manifest", join(here, "manifest.json")),
      `${JSON.stringify(manifest, null, 2)}\n`,
    );
    await writeFile(flag("--attribution", join(here, "ATTRIBUTION.md")), attribution(manifest));
    console.log(`${manifest.clips.length} clips, ${manifest.queries.length} queries`);
  }
}
