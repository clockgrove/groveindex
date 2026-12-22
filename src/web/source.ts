/**
 * A web source: the pages a URL file or a sitemap lists, and no others (no link is followed).
 * A page is one document whose id and `uri` are its URL and whose text is its main content as
 * markdown. Its views are the text views of that markdown, one viewport screenshot and full-page
 * tiles of viewport height. Captures are kept under `<stateDir>/web/pages/<sha256 of the URL>`.
 */
import { checkDeadline, readFetch } from "../deadline.ts";
import { isUtf8 } from "node:buffer";
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { inServer } from "../sandbox.ts";
import { articleConverter, ConvertError, markdownToText } from "@clockgrove/groveconvert";
import { wrapMarkdown } from "../canonical.ts";
import { convertFile } from "../parser.ts";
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
  fetchedPage,
  type FetchedPage,
  pageTiles,
  serverCapture,
  type ProcessedPage,
  type Viewport,
} from "./capture.ts";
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

const PAGE = "page.html";

/** What tells one fetch of a page from another: the text a reader sees, or the bytes when they are not text. */
async function textHash(body: Uint8Array): Promise<string> {
  // Invalid UTF-8 sequences would otherwise collapse to the same replacement character.
  if (!isUtf8(body)) return sha256Hex(body);
  try {
    const { document } = await convertFile(body, { name: PAGE });
    return sha256Hex(markdownToText(document.markdown));
  } catch (error) {
    if (error instanceof ConvertError) return sha256Hex(body);
    throw error;
  }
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
  const doFetch = readFetch(o.fetch);

  const get = async (url: string, headers: Record<string, string>): Promise<FetchedPage> => {
    const response = await doFetch(url, {
      headers: { "User-Agent": WEB_USER_AGENT, ...headers },
      redirect: "follow",
    });
    const page = await fetchedPage(url, response);
    checkDeadline();
    return page;
  };

  return {
    origin: WEB_ORIGIN,

    async list(): Promise<SourceDocument[]> {
      const listed = await listWeb({
        ...(o.urls !== undefined && { urls: o.urls }),
        ...(o.urlFile !== undefined && { urlFile: o.urlFile }),
        ...(o.sitemap !== undefined && { sitemap: o.sitemap }),
        fetch: doFetch,
      });
      const allowed = o.robots === false ? undefined : robotsGate({ fetch: doFetch });
      const docs: SourceDocument[] = [];
      let capture: Capture | Promise<Capture> | undefined;
      let started: Capture | undefined;
      try {
        for (const { url, lastmod } of listed) {
          checkDeadline();
          const verdict = allowed === undefined ? "allowed" : await allowed(url);
          checkDeadline();
          if (verdict === "disallowed") {
            o.onSkip?.(url, "robots.txt");
            continue;
          }
          const dir = webPageDir(o.stateDir, url);
          const prev = await readPrev(dir);
          checkDeadline();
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
          let fetched: FetchedPage | undefined;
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
                  prev !== undefined && prev.meta.textHash === (await textHash(fetched.body));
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
            const etag = fetched?.headers.etag;
            const lastModified = fetched?.headers["last-modified"];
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

          checkDeadline();
          capture ??= o.capture();
          started ??= await capture;
          checkDeadline();
          let processed: ProcessedPage | undefined;
          let page: CapturedPage;
          const maxTiles = o.maxTiles ?? MAX_TILES;
          if (inServer() && started[serverCapture]) {
            fetched ??= await get(url, {});
            if (fetched.status >= 400) {
              refused(fetched.status);
              continue;
            }
            processed = await started[serverCapture](fetched, viewport, maxTiles);
            page = processed.page;
          } else {
            page = await started.capture(url, { viewport });
          }
          checkDeadline();
          if (page.status >= 400) {
            refused(page.status);
            continue;
          }
          const { document } = await convertFile(Buffer.from(page.html), {
            name: PAGE,
            converter: articleConverter,
            // The browser gives the page as text, whatever charset its markup declares.
            hints: { url: page.finalUrl, encoding: "utf-8" },
          });
          const markdown = document.markdown.trim();
          checkDeadline();
          const title = page.title || document.metadata.title || url;
          const tiles = processed
            ? processed.tiles
            : pageTiles(page.fullPage, viewport.height, maxTiles);
          const version = sha256Hex(
            JSON.stringify({
              markdown,
              title,
              finalUrl: page.finalUrl,
              viewport: sha256Hex(page.viewport),
              tiles: tiles.map((t) => sha256Hex(t)),
            }),
          );
          checkDeadline();
          await mkdir(dir, { recursive: true });
          await writeFile(join(dir, "page.md"), markdown);
          await writeFile(join(dir, "viewport.png"), page.viewport);
          for (const [i, tile] of tiles.entries()) {
            checkDeadline();
            await writeFile(join(dir, `tile${i + 1}.png`), tile);
          }
          for (const name of await readdir(dir)) {
            checkDeadline();
            const n = /^tile(\d+)\.png$/.exec(name)?.[1];
            if (n !== undefined && Number(n) > tiles.length) await rm(join(dir, name));
          }
          const etag = page.headers.etag ?? fetched?.headers.etag;
          const lastModified = page.headers["last-modified"] ?? fetched?.headers["last-modified"];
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
            ...(fetched !== undefined && { textHash: await textHash(fetched.body) }),
            via: started.id,
          };
          await writeFile(join(dir, "page.json"), JSON.stringify(meta, null, 2));
          docs.push(documentOf(meta, markdown));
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
        wrapMarkdown(prev.markdown),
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
