/**
 * A web source: the pages a URL file or a sitemap lists, and no others (no link is followed).
 * A page is one document whose id and `uri` are its URL and whose text is its main content as
 * markdown. Its views are the text views of that markdown and, when the capture has pictures, one
 * viewport screenshot and full-page tiles of viewport height. Captures are kept under
 * `<stateDir>/web/pages/<sha256 of the URL>`.
 */
import { checkDeadline, readFetch } from "../deadline.ts";
import { isUtf8 } from "node:buffer";
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { inServer } from "../sandbox.ts";
import type { PageCapture } from "@clockgrove/groveconvert/capture";
import type { CaptureForecast } from "../contract/conversion.ts";
import type { Retention } from "../hosted/route.ts";
import { articleConverter, ConvertError, markdownToText } from "@clockgrove/groveconvert";
import { redactSecrets } from "../secrets.ts";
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
  PageUnreachable,
  pageTiles,
  serverCapture,
  type ProcessedPage,
  type Viewport,
} from "./capture.ts";
import { listWeb } from "./list.ts";
import { robotsGate, WEB_USER_AGENT } from "./robots.ts";
import { checkTerms, isHtml, recordService, serviceCapture, serviceFailure } from "./service.ts";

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
  /** Renders changed pages; called at most once per listing, and only when a page needs capture. Give this or `captureWith`. */
  capture?: () => Capture | Promise<Capture>;
  /**
   * A service that captures changed pages in place of `capture`, such as GroveConvert's
   * `contextDevCapture`. A page it is asked for has its address sent there and may cost money;
   * `pendingSource` counts those pages first and asks it for none.
   */
  captureWith?: PageCapture;
  /** "provider-terms" lets `captureWith` be sent addresses under its own retention terms; "zero" (the default) refuses such a service. */
  retention?: Retention;
  /** Whether the index holds a page. With it, a page the service was too slow for, never captured and not indexed, is left out; else that stops the run. */
  isIndexed?: (url: string) => Promise<boolean>;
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
   * when it is left out; "robots.txt unavailable", "unreachable" or "HTTP <status>" (5xx, 408, 425
   * or 429) when the host failed or was busy, and then
   * ", stored capture kept" when an earlier capture stays listed in its place. What `captureWith`
   * says of a page is "<service>: <reason>".
   */
  onSkip?: (url: string, reason: string) => void;
}

interface PageMeta {
  url: string;
  version: string;
  title: string;
  finalUrl: string;
  capturedAt: string;
  /** False when the capture came without a picture. */
  viewport?: false;
  tiles: number;
  /** Set from a service's capture until a sync that lists it ends, so a stopped run's captures are not paid for twice. */
  unsynced?: true;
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

/** What a site answers a page it may give later: too slow, too early, too many requests. */
const BUSY = [408, 425, 429];

/** Whether a site refuses GroveIndex's own request, which says nothing of what a service gets. 404 and 410 say the page is gone. */
const refuses = (status: number): boolean =>
  status >= 400 && status < 500 && status !== 404 && status !== 410;

export function webSource(o: WebSourceOptions): Source {
  return createWebSource(o);
}

function createWebSource(
  o: WebSourceOptions,
  secrets?: Pick<import("../remove-secrets.ts").SecretRemoval, "text">,
): Source {
  const pageDir = (url: string) => webPageDir(o.stateDir, secrets ? "remove-secrets:" + url : url);
  const service = o.captureWith;
  if ((service === undefined) === (o.capture === undefined)) {
    throw new GroveIndexError("invalid_input", "Give a web source either capture or captureWith.");
  }
  const makeCapture = o.capture ?? (() => serviceCapture(service as PageCapture));
  /** The captures this source listed that no sync had ended with. */
  const unsynced = new Map<string, PageMeta>();
  const viewport = o.viewport ?? DEFAULT_VIEWPORT;
  const doFetch = readFetch(o.fetch);

  const get = async (url: string, headers: Record<string, string>): Promise<FetchedPage> => {
    try {
      const response = await doFetch(url, {
        headers: { "User-Agent": WEB_USER_AGENT, ...headers },
        redirect: "follow",
      });
      return await fetchedPage(url, response);
    } catch (error) {
      if (error instanceof GroveIndexError) throw error;
      throw new PageUnreachable(url, error);
    } finally {
      // A call that was ended must not pass for a page that cannot be reached.
      checkDeadline();
    }
  };

  /** `get`, or undefined when the site does not answer GroveIndex but may answer the named service. */
  const look = async (
    url: string,
    headers: Record<string, string>,
  ): Promise<FetchedPage | undefined> => {
    if (service === undefined) return get(url, headers);
    try {
      const page = await get(url, headers);
      return refuses(page.status) ? undefined : page;
    } catch {
      checkDeadline();
      return undefined;
    }
  };

  /** The pages' documents. With `forecast`, a page to capture is counted there and not listed. */
  const listPages = async (forecast?: CaptureForecast): Promise<SourceDocument[]> => {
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
        const dir = pageDir(url);
        const prev = await readPrev(dir);
        checkDeadline();
        const keep = (meta: PageMeta, markdown: string) => {
          if (meta.unsynced) unsynced.set(dir, meta);
          docs.push(documentOf(meta, markdown));
        };
        // A host that fails or is busy (robots.txt or the page unreachable or 5xx, the page 408,
        // 425 or 429) leaves an earlier capture listed, so it never removes the page from the index.
        const hostFailed = (reason: string) => {
          if (prev === undefined) {
            o.onSkip?.(url, reason);
            return;
          }
          o.onSkip?.(url, `${reason}, stored capture kept`);
          keep(prev.meta, prev.markdown);
        };
        const refused = (status: number) => {
          if (status >= 500 || BUSY.includes(status)) hostFailed(`HTTP ${status}`);
          else o.onSkip?.(url, `HTTP ${status}`);
        };
        if (verdict === "unavailable") {
          hostFailed("robots.txt unavailable");
          continue;
        }
        try {
          let fetched: FetchedPage | undefined;
          let asked = false;
          let unchanged = false;
          let decided = false;

          if (o.force !== true) {
            const conditional: Record<string, string> = {};
            if (prev?.meta.etag) conditional["If-None-Match"] = prev.meta.etag;
            if (prev?.meta.lastModified) conditional["If-Modified-Since"] = prev.meta.lastModified;
            if (Object.keys(conditional).length > 0) {
              const answer = await look(url, conditional);
              asked = true;
              if (answer?.status === 304) {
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
                if (!asked) fetched = await look(url, {});
                if (fetched !== undefined && fetched.status >= 400) {
                  refused(fetched.status);
                  continue;
                }
                unchanged =
                  prev !== undefined &&
                  (fetched === undefined
                    ? prev.meta.unsynced === true
                    : prev.meta.textHash === (await textHash(fetched.body)));
              }
            }
          } else if (lastmod === undefined) {
            // A forced run still records the page's text hash, so the next run can compare.
            fetched = await look(url, {});
            if (fetched !== undefined && fetched.status >= 400) {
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
            keep(meta, prev.markdown);
            continue;
          }

          const type = fetched?.headers["content-type"];
          if (service !== undefined && type !== undefined && !isHtml(type)) {
            hostFailed(`not a web page: ${type}`);
            continue;
          }
          if (forecast !== undefined) {
            forecast.ids.push(url);
            continue;
          }

          checkDeadline();
          if (service !== undefined && started === undefined) {
            await recordService(o.stateDir, service);
          }
          capture ??= makeCapture();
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
            try {
              page = await started.capture(url, { viewport });
            } catch (e) {
              checkDeadline();
              if (service === undefined || !(e instanceof ConvertError)) throw e;
              const { reason, status, option } = e.details;
              const why = `${service.id}: ${String(reason ?? e.code).replaceAll("_", " ")}`;
              if (e.code === "page_failed") {
                if (typeof status === "number" && status >= 400) refused(status);
                else if (reason === "not_found" || reason === "blocked") o.onSkip?.(url, why);
                else hostFailed(why);
              } else if (e.code === "invalid_input" && option === "url") {
                hostFailed(`not sent to ${service.id}: ${e.message}`);
              } else if (
                reason === "timeout" &&
                (prev !== undefined || (await o.isIndexed?.(url)) === false)
              ) {
                hostFailed(why);
              } else throw serviceFailure(service, url, e);
              continue;
            }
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
          const markdown = (secrets?.text(document.markdown, url) ?? document.markdown).trim();
          checkDeadline();
          const rawTitle = page.title || document.metadata.title || url;
          // A converted title copies the page heading already counted in Markdown.
          const title =
            secrets && !page.title && document.metadata.title
              ? redactSecrets(rawTitle).text
              : (secrets?.text(rawTitle, url) ?? rawTitle);
          const tiles = processed
            ? processed.tiles
            : page.fullPage
              ? pageTiles(page.fullPage, viewport.height, maxTiles)
              : [];
          const screen =
            page.viewport ?? (page.fullPage && pageTiles(page.fullPage, viewport.height, 1)[0]);
          const version = sha256Hex(
            JSON.stringify({
              markdown,
              title,
              finalUrl: page.finalUrl,
              viewport: screen && sha256Hex(screen),
              tiles: tiles.map((t) => sha256Hex(t)),
            }),
          );
          checkDeadline();
          await mkdir(dir, { recursive: true });
          await writeFile(join(dir, "page.md"), markdown);
          if (screen) await writeFile(join(dir, "viewport.png"), screen);
          else await rm(join(dir, "viewport.png"), { force: true });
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
            ...(screen === undefined && { viewport: false }),
            tiles: tiles.length,
            ...(service !== undefined && { unsynced: true }),
            ...(etag !== undefined && { etag }),
            ...(lastModified !== undefined && { lastModified }),
            ...(lastmod !== undefined && { lastmod }),
            ...(fetched !== undefined && { textHash: await textHash(fetched.body) }),
            via: started.id,
          };
          await writeFile(join(dir, "page.json"), JSON.stringify(meta, null, 2));
          keep(meta, markdown);
        } catch (error) {
          checkDeadline();
          if (!(error instanceof PageUnreachable)) throw error;
          hostFailed("unreachable");
        }
      }
    } finally {
      await started?.close?.();
    }
    return docs;
  };

  return {
    origin: WEB_ORIGIN,
    withSecretRemoval: (removal) => createWebSource(o, removal),

    async list(): Promise<SourceDocument[]> {
      if (service !== undefined) checkTerms(service, o.retention);
      return listPages();
    },

    ...(service !== undefined && {
      async forecastCaptures() {
        const capture: CaptureForecast = {
          service: service.id,
          pages: 0,
          price: { usd: 0 },
          ids: [],
        };
        const docs = await listPages(capture);
        capture.pages = capture.ids.length;
        if (service.paid && capture.pages > 0) {
          const { price } = service;
          capture.price = price === "unknown" ? price : { usd: price.usd * capture.pages };
        }
        return { docs, capture };
      },
    }),

    async forget(): Promise<void> {
      for (const [dir, { unsynced: _, ...meta }] of unsynced) {
        await writeFile(join(dir, "page.json"), JSON.stringify(meta, null, 2));
      }
      unsynced.clear();
    },

    async load(doc: SourceDocument, model?: PassageModel): Promise<LoadedDocument> {
      const dir = pageDir(doc.id);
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
        if (prev.meta.viewport !== false) {
          views.push({ view: "viewport", kind: "image", image: await image("viewport.png") });
        }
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
