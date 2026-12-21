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
  /** PNG of the first viewport. */
  viewport: Uint8Array;
  /** PNG of the whole page. */
  fullPage: Uint8Array;
}

export const serverCapture = Symbol("serverCapture");

export interface FetchedPage {
  url: string;
  body: string;
  status: number;
  headers: Record<string, string>;
}

export interface ProcessedPage {
  page: CapturedPage;
  extracted: { markdown: string; title: string };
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
