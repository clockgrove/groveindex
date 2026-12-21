/**
 * Builds bench/manifest.json (without card texts) and bench/ATTRIBUTION.md from sources.json, the
 * picks of openly licensed Wikimedia Commons files, and the written queries of queries.ts. `node
 * bench/build-manifest.ts [--sources f] [--manifest f] [--attribution f] [--images dir]`: every
 * file is resolved through the Commons API, its licence checked (CC0 or CC BY, else it throws) and
 * its image downloaded into the cache folder to pin sha256 and size. Card texts come later from
 * write-card-texts.ts, relevance from judge-relevance.ts; this script keeps any already written (a
 * reworded query loses its judgements).
 */
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { USER_AGENT } from "./fetch.ts";
import {
  attribution,
  KINDS,
  MANIFEST_FORMAT,
  relevantOf,
  type Kind,
  type Manifest,
  type ManifestImage,
  type WrittenQuery,
} from "./manifest.ts";
import { commonsLicence, LicenceRefused, stripTags } from "./media/build-manifest.ts";
import { fetchThrottled } from "./media/fetch.ts";
import { WRITTEN_QUERIES } from "./queries.ts";

export { attribution };

/** One pick: a Commons file, the kind of picture it is and what it shows. */
export interface ImagePick {
  commons: string;
  kind: Kind;
  group: string;
}

export interface Sources {
  images: ImagePick[];
}

/** An image as the Commons API and the download resolved it, before labels. */
export type Resolved = ManifestImage & { commons: string };

const API = "https://commons.wikimedia.org/w/api.php";
const BATCH = 50;
const REQUEST_TIMEOUT_MS = 5 * 60_000;
const THUMB_WIDTH = 500;

/** A Commons title as the API normalises it: spaces, not underscores. */
export const commonsKey = (title: string): string => title.replaceAll("_", " ").trim();

/** The Commons title a landing page address names. */
export function titleOfLanding(landingUrl: string): string {
  return commonsKey(decodeURIComponent(new URL(landingUrl).pathname.replace(/^\/wiki\//, "")));
}

/** The pinned data of a manifest's images, as `buildManifest` takes it, with no network. */
export function resolvedFrom(m: Manifest): Resolved[] {
  return m.images.map((i) => ({ ...i, commons: titleOfLanding(i.landingUrl) }));
}

type Json = Record<string, unknown>;
const asObject = (v: unknown): Json =>
  typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Json) : {};
const asArray = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

export interface FetchOptions {
  fetch?: typeof fetch;
  /** Where the downloaded images are kept, as `<id>.bin`, the names `fetchImages` reads. */
  imagesDir?: string;
  sleep?: (ms: number) => Promise<void>;
}

async function get(f: typeof fetch, what: string, url: string, sleep?: FetchOptions["sleep"]) {
  try {
    const res = await fetchThrottled(f, url, {
      headers: { "User-Agent": USER_AGENT },
      timeoutMs: REQUEST_TIMEOUT_MS,
      ...(sleep ? { sleep } : {}),
    });
    if (!res.ok) throw new Error(`answered ${res.status}`);
    return res;
  } catch (e) {
    throw new Error(`${what}: ${url} ${e instanceof Error ? e.message : String(e)}`);
  }
}

/**
 * The address to download: an SVG, or a file wider than the thumbnail, is fetched as the 500-px
 * thumbnail; any other file as itself. The thumbnail host is rewritten to the upload host, which
 * serves the same path.
 */
export function downloadUrl(info: Json): { url: string; width: number; height: number } {
  const svg = info.mime === "image/svg+xml";
  const width = Number(info.width);
  const thumb = svg || width > THUMB_WIDTH;
  const address = new URL(String(thumb ? info.thumburl : info.url));
  address.host = "upload.wikimedia.org";
  address.search = "";
  address.hash = "";
  return {
    url: address.href,
    width: Number(thumb ? info.thumbwidth : info.width),
    height: Number(thumb ? info.thumbheight : info.height),
  };
}

const sha256 = (b: Uint8Array): string => createHash("sha256").update(b).digest("hex");

/** Resolves every pick: titles in batches of 50, each licence checked, each image downloaded. */
export async function resolveImages(sources: Sources, o: FetchOptions = {}): Promise<Resolved[]> {
  const f = o.fetch ?? fetch;
  const titles = sources.images.map((p) => commonsKey(p.commons));
  const found = new Map<string, Json>();
  for (let at = 0; at < titles.length; at += BATCH) {
    const api = new URL(API);
    for (const [k, v] of Object.entries({
      action: "query",
      prop: "imageinfo",
      iiprop: "url|size|mime|extmetadata",
      iiurlwidth: String(THUMB_WIDTH),
      iiextmetadatafilter: "LicenseShortName|LicenseUrl|Artist|ObjectName",
      format: "json",
      formatversion: "2",
      titles: titles.slice(at, at + BATCH).join("|"),
    }))
      api.searchParams.set(k, v);
    const query = asObject(
      asObject(await (await get(f, "Commons", api.href, o.sleep)).json()).query,
    );
    // A title the API normalised comes back under its new name; a redirect has no image and fails below.
    const renamed = new Map<string, string>();
    for (const r of asArray(query.normalized).map(asObject))
      renamed.set(commonsKey(String(r.from)), commonsKey(String(r.to)));
    for (const page of asArray(query.pages).map(asObject))
      found.set(commonsKey(String(page.title)), page);
    for (const t of titles.slice(at, at + BATCH)) {
      const page = found.get(renamed.get(t) ?? t);
      if (page) found.set(t, page);
    }
  }
  if (o.imagesDir) await mkdir(o.imagesDir, { recursive: true });
  const out: Resolved[] = [];
  for (const pick of sources.images) {
    const title = commonsKey(pick.commons);
    const page = found.get(title);
    const info = asObject(asArray(page?.imageinfo)[0]);
    if (page === undefined || page.missing === true || typeof info.url !== "string")
      throw new Error(`${pick.commons}: Commons has no such file`);
    const meta = asObject(info.extmetadata);
    const value = (key: string): unknown => asObject(meta[key]).value;
    const licence = commonsLicence(value("LicenseShortName"), value("LicenseUrl"));
    if (!licence)
      throw new LicenceRefused(
        `${pick.commons}: licence ${String(value("LicenseShortName"))} is neither CC0 nor CC BY`,
      );
    const creator = stripTags(String(value("Artist") ?? ""));
    if (creator === "" && licence.license === "CC BY")
      throw new Error(`${pick.commons}: a CC BY image needs a creator to credit`);
    const where = downloadUrl(info);
    const body = new Uint8Array(
      await (await get(f, pick.commons, where.url, o.sleep)).arrayBuffer(),
    );
    const digest = sha256(body);
    const id = `cm-${digest.slice(0, 10)}`;
    if (o.imagesDir) await writeFile(join(o.imagesDir, `${id}.bin`), body);
    const name = title.replace(/^File:/, "").replaceAll(" ", "_");
    const ext = /\.([A-Za-z0-9]+)$/.exec(new URL(where.url).pathname)?.[1]?.toLowerCase() ?? "";
    out.push({
      commons: title,
      id,
      file: name.toLowerCase().endsWith(`.${ext}`) ? name : `${name}.${ext}`,
      url: where.url,
      sha256: digest,
      width: where.width,
      height: where.height,
      ...licence,
      creator: creator || "unknown",
      title: stripTags(String(value("ObjectName") ?? "")) || name.replace(/\.[^.]+$/, ""),
      landingUrl: String(info.descriptionurl ?? ""),
    });
  }
  return out;
}

/** The manifest the picks, the written queries and the resolved images make; no network. */
export function buildManifest(
  resolved: Resolved[],
  sources: Sources,
  queries: { kind: Kind; text: string }[],
  previous?: Manifest,
): Manifest {
  const byTitle = new Map(resolved.map((r) => [commonsKey(r.commons), r]));
  const old = new Map((previous?.images ?? []).map((i) => [i.id, i]));
  const seen = new Set<string>();
  const entries = sources.images.map((pick) => {
    if (!(KINDS as readonly string[]).includes(pick.kind))
      throw new Error(`${pick.commons}: ${String(pick.kind)} is not a kind`);
    const r = byTitle.get(commonsKey(pick.commons));
    if (!r) throw new Error(`${pick.commons} is not resolved`);
    if (seen.has(r.id)) throw new Error(`${pick.commons} repeats image ${r.id}`);
    seen.add(r.id);
    const { commons: _, ...image } = r;
    const card = old.get(r.id)?.card;
    return { image: { ...image, ...(card ? { card } : {}) } as ManifestImage, pick };
  });
  entries.sort((a, b) => (a.image.id < b.image.id ? -1 : 1));
  const writtenQueries = queries.map((q, i): WrittenQuery => {
    const id = `q${String(i + 1).padStart(2, "0")}`;
    // A query whose kind and words are unchanged keeps its pool and judgements; a changed one starts over.
    const was = previous?.writtenQueries.find(
      (x) => x.id === id && x.kind === q.kind && x.text === q.text,
    );
    return {
      id,
      kind: q.kind,
      text: q.text,
      ...(was?.candidates ? { candidates: was.candidates } : {}),
      ...(was?.pooledBy ? { pooledBy: was.pooledBy } : {}),
      ...(was?.judgements ? { judgements: was.judgements } : {}),
    };
  });
  const used = new Set([
    ...entries.flatMap((e) => (e.image.card ? [e.image.card.prompt] : [])),
    ...writtenQueries.flatMap((q) => (q.judgements ?? []).map((j) => j.prompt)),
  ]);
  const prompts = Object.fromEntries(
    Object.entries(previous?.prompts ?? {}).filter(([key]) => used.has(key)),
  );
  return {
    format: MANIFEST_FORMAT,
    description: `${entries.length} openly licensed images (CC0 or CC BY, each credited in ATTRIBUTION.md) of six kinds: photographs, screenshots and UI, diagrams and charts, illustrations, icons, and pixel art. Images are fetched by URL, checked by sha256 and never committed. By-look relevance is the same kind and the same group; by-words relevance is a decision model's judgement of each pooled candidate image against the query.`,
    strata: {
      kinds: [...KINDS],
      groups: [...new Set(entries.map((e) => e.pick.group))].sort(),
    },
    prompts,
    images: entries.map((e) => e.image),
    labels: entries.map((e) => ({ image: e.image.id, kind: e.pick.kind, group: e.pick.group })),
    lookQueries: entries.map((e) => e.image.id),
    writtenQueries,
  };
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const flag = (name: string, fallback: string): string => {
    const i = args.indexOf(name);
    return i >= 0 && args[i + 1] ? args[i + 1]! : fallback;
  };
  const dir = import.meta.dirname;
  const sources = JSON.parse(await readFile(flag("--sources", join(dir, "sources.json")), "utf8"));
  const manifestPath = flag("--manifest", join(dir, "manifest.json"));
  const previous = await readFile(manifestPath, "utf8").then(
    (s) => JSON.parse(s) as Manifest,
    () => undefined,
  );
  const resolved = await resolveImages(sources as Sources, {
    imagesDir: flag("--images", join(dir, ".cache")),
  });
  const m = buildManifest(resolved, sources as Sources, WRITTEN_QUERIES, previous);
  await writeFile(manifestPath, `${JSON.stringify(m, null, 2)}\n`);
  await writeFile(flag("--attribution", join(dir, "ATTRIBUTION.md")), attribution(m));
  for (const q of m.writtenQueries)
    console.log(q.id, q.kind, q.text, q.judgements ? relevantOf(q).length : "not judged");
  console.log(`${m.images.length} images, ${m.writtenQueries.length} queries`);
}
