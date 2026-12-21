/**
 * A web source: the pages a URL file or a sitemap lists, and no others (no link is followed).
 * A page is one document whose id and `uri` are its URL and whose text is its main content as
 * markdown. Its views are the text views of that markdown, one viewport screenshot and full-page
 * tiles of viewport height. Captures are kept under `<stateDir>/web/pages/<sha256 of the URL>`.
 */
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { inServer } from "../sandbox.ts";
import { wrapText } from "../canonical.ts";
import { GroveIndexError } from "../errors.ts";
import {
  type LoadedDocument,
  type LoadedView,
  type Source,
  type SourceDocument,
  sha256Hex,
} from "../source.ts";
import type { Fields } from "../store.ts";
import type { PassageModel } from "../passages.ts";
import { viewsOf } from "../views.ts";
import {
  type Capture,
  type CapturedPage,
  DEFAULT_VIEWPORT,
  MAX_TILES,
  pageTiles,
  serverCapture,
  type ProcessedPage,
  type Viewport,
} from "./capture.ts";
import { extractMarkdown } from "./extract.ts";
import { listWeb } from "./list.ts";
import { robotsGate, WEB_USER_AGENT } from "./robots.ts";

export const WEB_ORIGIN = "web";
export const WEB_FIELDS: Fields = {
  title: "string",
  host: "string",
  finalUrl: "string",
  capturedAt: "string",
};

export interface WebSourceOptions {
  urls?: string[];
  urlFile?: string;
  sitemap?: string;
  /** Renders changed pages; called at most once per listing, and only when a page needs capture. */
  capture: () => Capture | Promise<Capture>;
  /** GroveIndex's state directory; captures are kept under <stateDir>/web/pages. */
  stateDir: string;
  viewport?: Viewport;
  /** false skips robots.txt: the explicit override. */
  robots?: boolean;
  /** Capture every page again, whatever its validators say. */
  force?: boolean;
  /** For robots.txt, the sitemap and conditional requests. */
  fetch?: typeof fetch;
  maxTiles?: number;
  /**
   * Called for each URL left out or not captured this run, with why: "robots.txt" or "HTTP <status>"
   * when it is left out; "robots.txt unavailable" or "HTTP <5xx>" when the host failed, and then
   * ", stored capture kept" when an earlier capture stays listed in its place.
   */
  onSkip?: (url: string, reason: string) => void;
}

interface PageMeta {
  url: string;
  version: string;
  title: string;
  finalUrl: string;
  capturedAt: string;
  tiles: number;
  etag?: string;
  lastModified?: string;
  lastmod?: string;
  textHash?: string;
  via: string;
}

/** `<stateDir>/web/pages/<sha256 hex of the URL>`: where a page's captures are kept. */
export function webPageDir(stateDir: string, url: string): string {
  return join(stateDir, "web", "pages", sha256Hex(url));
}

interface Fetched {
  url: string;
  status: number;
  headers: Headers;
  body: string;
}

/** The text a reader sees: scripts, styles, noscript and comments dropped, tags stripped, whitespace collapsed. */
function visibleText(html: string): string {
  return html
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<(script|style|noscript)\b[\s\S]*?<\/\1\s*>/gi, " ")
    .replace(/<[^>]*>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function documentOf(meta: PageMeta, markdown: string): SourceDocument {
  return {
    id: meta.url,
    uri: meta.url,
    path: meta.url,
    version: meta.version,
    text: markdown,
    textInViews: true,
    fields: {
      title: meta.title,
      host: new URL(meta.url).host,
      finalUrl: meta.finalUrl,
      capturedAt: meta.capturedAt,
    },
    provenance: {
      via: meta.via,
      sourceUri: meta.finalUrl,
      retrievedAt: meta.capturedAt,
      mediaType: "text/html",
    },
  };
}

async function readPrev(dir: string): Promise<{ meta: PageMeta; markdown: string } | undefined> {
  try {
    const meta = JSON.parse(await readFile(join(dir, "page.json"), "utf8")) as PageMeta;
    if (typeof meta.version !== "string") return undefined;
    return { meta, markdown: await readFile(join(dir, "page.md"), "utf8") };
  } catch {
    return undefined;
  }
}

export function webSource(o: WebSourceOptions): Source {
  const viewport = o.viewport ?? DEFAULT_VIEWPORT;
  const doFetch = o.fetch ?? fetch;

  const get = async (url: string, headers: Record<string, string>): Promise<Fetched> => {
    const response = await doFetch(url, {
      headers: { "User-Agent": WEB_USER_AGENT, ...headers },
      redirect: "follow",
    });
    if (response.status === 304) {
      await response.body?.cancel();
      return { url: response.url || url, status: 304, headers: response.headers, body: "" };
    }
    return {
      url: response.url || url,
      status: response.status,
      headers: response.headers,
      body: await response.text(),
    };
  };

  return {
    origin: WEB_ORIGIN,

    async list(): Promise<SourceDocument[]> {
      const listed = await listWeb({
        ...(o.urls !== undefined && { urls: o.urls }),
        ...(o.urlFile !== undefined && { urlFile: o.urlFile }),
        ...(o.sitemap !== undefined && { sitemap: o.sitemap }),
        ...(o.fetch !== undefined && { fetch: o.fetch }),
      });
      const allowed =
        o.robots === false ? undefined : robotsGate(o.fetch ? { fetch: o.fetch } : {});
      const docs: SourceDocument[] = [];
      let capture: Capture | Promise<Capture> | undefined;
      let started: Capture | undefined;
      try {
        for (const { url, lastmod } of listed) {
          const verdict = allowed === undefined ? "allowed" : await allowed(url);
          if (verdict === "disallowed") {
            o.onSkip?.(url, "robots.txt");
            continue;
          }
          const dir = webPageDir(o.stateDir, url);
          const prev = await readPrev(dir);
          // A host that fails (robots.txt unreachable or 5xx, the page 5xx) leaves an earlier
          // capture listed, so one server error never removes the page from the index.
          const hostFailed = (reason: string) => {
            if (prev === undefined) {
              o.onSkip?.(url, reason);
              return;
            }
            o.onSkip?.(url, `${reason}, stored capture kept`);
            docs.push(documentOf(prev.meta, prev.markdown));
          };
          const refused = (status: number) => {
            if (status >= 500) hostFailed(`HTTP ${status}`);
            else o.onSkip?.(url, `HTTP ${status}`);
          };
          if (verdict === "unavailable") {
            hostFailed("robots.txt unavailable");
            continue;
          }
          let fetched: Fetched | undefined;
          let unchanged = false;
          let decided = false;

          if (o.force !== true) {
            const conditional: Record<string, string> = {};
            if (prev?.meta.etag) conditional["If-None-Match"] = prev.meta.etag;
            if (prev?.meta.lastModified) conditional["If-Modified-Since"] = prev.meta.lastModified;
            if (Object.keys(conditional).length > 0) {
              const answer = await get(url, conditional);
              if (answer.status === 304) {
                unchanged = true;
                decided = true;
              } else fetched = answer;
            }
            if (!decided) {
              if (fetched !== undefined && fetched.status >= 400) {
                refused(fetched.status);
                continue;
              }
              if (lastmod !== undefined) {
                unchanged = prev !== undefined && prev.meta.lastmod === lastmod;
              } else {
                fetched ??= await get(url, {});
                if (fetched.status >= 400) {
                  refused(fetched.status);
                  continue;
                }
                unchanged =
                  prev !== undefined && prev.meta.textHash === sha256Hex(visibleText(fetched.body));
              }
            }
          } else if (lastmod === undefined) {
            // A forced run still records the page's text hash, so the next run can compare.
            fetched = await get(url, {});
            if (fetched.status >= 400) {
              refused(fetched.status);
              continue;
            }
          }

          if (unchanged && prev !== undefined) {
            let meta = prev.meta;
            const etag = fetched?.headers.get("etag") ?? undefined;
            const lastModified = fetched?.headers.get("last-modified") ?? undefined;
            if (
              (etag !== undefined && etag !== meta.etag) ||
              (lastModified !== undefined && lastModified !== meta.lastModified)
            ) {
              meta = {
                ...meta,
                ...(etag !== undefined && { etag }),
                ...(lastModified !== undefined && { lastModified }),
              };
              await writeFile(join(dir, "page.json"), JSON.stringify(meta, null, 2));
            }
            docs.push(documentOf(meta, prev.markdown));
            continue;
          }

          capture ??= o.capture();
          started ??= await capture;
          let processed: ProcessedPage | undefined;
          let page: CapturedPage;
          const maxTiles = o.maxTiles ?? MAX_TILES;
          if (inServer() && started[serverCapture]) {
            fetched ??= await get(url, {});
            if (fetched.status >= 400) {
              refused(fetched.status);
              continue;
            }
            processed = await started[serverCapture](
              { ...fetched, headers: Object.fromEntries(fetched.headers) },
              viewport,
              maxTiles,
            );
            page = processed.page;
          } else {
            page = await started.capture(url, { viewport });
          }
          if (page.status >= 400) {
            refused(page.status);
            continue;
          }
          const extracted = processed
            ? processed.extracted
            : await extractMarkdown(page.html, page.finalUrl);
          const title = page.title || extracted.title || url;
          const tiles = processed
            ? processed.tiles
            : pageTiles(page.fullPage, viewport.height, maxTiles);
          const version = sha256Hex(
            JSON.stringify({
              markdown: extracted.markdown,
              title,
              finalUrl: page.finalUrl,
              viewport: sha256Hex(page.viewport),
              tiles: tiles.map((t) => sha256Hex(t)),
            }),
          );
          await mkdir(dir, { recursive: true });
          await writeFile(join(dir, "page.md"), extracted.markdown);
          await writeFile(join(dir, "viewport.png"), page.viewport);
          for (const [i, tile] of tiles.entries()) {
            await writeFile(join(dir, `tile${i + 1}.png`), tile);
          }
          for (const name of await readdir(dir)) {
            const n = /^tile(\d+)\.png$/.exec(name)?.[1];
            if (n !== undefined && Number(n) > tiles.length) await rm(join(dir, name));
          }
          const etag = page.headers.etag ?? fetched?.headers.get("etag") ?? undefined;
          const lastModified =
            page.headers["last-modified"] ?? fetched?.headers.get("last-modified") ?? undefined;
          const meta: PageMeta = {
            url,
            version,
            title,
            finalUrl: page.finalUrl,
            capturedAt: new Date().toISOString(),
            tiles: tiles.length,
            ...(etag !== undefined && { etag }),
            ...(lastModified !== undefined && { lastModified }),
            ...(lastmod !== undefined && { lastmod }),
            ...(fetched !== undefined && { textHash: sha256Hex(visibleText(fetched.body)) }),
            via: started.id,
          };
          await writeFile(join(dir, "page.json"), JSON.stringify(meta, null, 2));
          docs.push(documentOf(meta, extracted.markdown));
        }
      } finally {
        await started?.close?.();
      }
      return docs;
    },

    async load(doc: SourceDocument, model?: PassageModel): Promise<LoadedDocument> {
      const dir = webPageDir(o.stateDir, doc.id);
      const prev = await readPrev(dir);
      if (prev === undefined) {
        throw new GroveIndexError("invalid_input", `The capture of ${doc.id} is missing.`, {
          hint: "Index again with --rebuild.",
          details: { id: doc.id, dir },
        });
      }
      const bytes = new Uint8Array(Buffer.from(prev.markdown, "utf8"));
      const views: LoadedView[] = viewsOf(
        wrapText(doc.id, bytes, "text/markdown"),
        {},
        prev.meta.title || doc.id,
        model,
      );
      const image = async (name: string) => new Uint8Array(await readFile(join(dir, name)));
      try {
        views.push({ view: "viewport", kind: "image", image: await image("viewport.png") });
        for (let i = 1; i <= prev.meta.tiles; i++) {
          views.push({ view: `tile${i}`, kind: "image", image: await image(`tile${i}.png`) });
        }
      } catch (cause) {
        throw new GroveIndexError("invalid_input", `The capture of ${doc.id} is incomplete.`, {
          hint: "Index again with --rebuild.",
          details: { id: doc.id, dir },
          cause,
        });
      }
      return { bytes, sha256: doc.version, views };
    },
  };
}
