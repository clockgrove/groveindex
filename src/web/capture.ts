import { PNG } from "pngjs";
import { GroveIndexError } from "../errors.ts";

export interface Viewport {
  width: number;
  height: number;
}

export interface CaptureOptions {
  viewport: Viewport;
}

/** One page as a browser rendered it. */
export interface CapturedPage {
  /** The URL after redirects. */
  finalUrl: string;
  /** The main document's HTTP status; 0 when unknown. */
  status: number;
  /** The main document's response headers, names lower-case. */
  headers: Record<string, string>;
  /** The rendered DOM as HTML. */
  html: string;
  title: string;
  /** PNG of the first viewport; cut from the top of `fullPage` when absent. */
  viewport?: Uint8Array;
  /** PNG of the whole page. With no picture at all, the page is indexed by its text. */
  fullPage?: Uint8Array;
}

export const serverCapture = Symbol("serverCapture");

export interface FetchedPage {
  url: string;
  body: Uint8Array;
  status: number;
  headers: Record<string, string>;
}

export async function fetchedPage(url: string, response: Response): Promise<FetchedPage> {
  // Fetch omits fragments, but the page may route on location.hash.
  const finalUrl = new URL(response.url || url);
  if (!finalUrl.hash) finalUrl.hash = new URL(url).hash;
  return {
    url: finalUrl.href,
    status: response.status,
    headers: Object.fromEntries(response.headers),
    body: new Uint8Array(await response.arrayBuffer()),
  };
}

/** The page's host did not answer, which says nothing of the page. The listing goes on without it. */
export class PageUnreachable extends GroveIndexError {
  constructor(url: string, cause: unknown) {
    super("remote_failed", `${url} cannot be reached.`, { details: { url }, cause });
  }
}

export interface ProcessedPage {
  page: CapturedPage;
  tiles: Uint8Array[];
}

/** What renders a page; GroveIndex ships `playwrightCapture` and `ScriptedCapture`. */
export interface Capture {
  /** Recorded as the document's provenance `via`. */
  readonly id: string;
  capture(url: string, options: CaptureOptions): Promise<CapturedPage>;
  [serverCapture]?(
    document: FetchedPage,
    viewport: Viewport,
    maxTiles: number,
  ): Promise<ProcessedPage>;
  /** Releases the browser; called once a listing is done. */
  close?(): Promise<void>;
}

export const DEFAULT_VIEWPORT: Viewport = { width: 1280, height: 800 };
export const MAX_TILES = 20;

/** The full-page PNG cut top to bottom into tiles of `height` pixels (the last may be shorter), at most `max`; each a PNG. */
export function pageTiles(fullPage: Uint8Array, height: number, max = MAX_TILES): Uint8Array[] {
  if (!Number.isInteger(height) || height < 1) {
    throw new GroveIndexError(
      "invalid_input",
      `Tile height must be a positive integer, got ${height}.`,
    );
  }
  let png: PNG;
  try {
    png = PNG.sync.read(Buffer.from(fullPage));
  } catch (error) {
    throw new GroveIndexError("invalid_input", "The full-page image is not a PNG.", {
      cause: error,
    });
  }
  const tiles: Uint8Array[] = [];
  for (let top = 0; top < png.height && tiles.length < max; top += height) {
    const rows = Math.min(height, png.height - top);
    const tile = new PNG({ width: png.width, height: rows });
    png.data.copy(tile.data, 0, top * png.width * 4, (top + rows) * png.width * 4);
    tiles.push(new Uint8Array(PNG.sync.write(tile)));
  }
  return tiles;
}
