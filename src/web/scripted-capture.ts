import { createHash } from "node:crypto";
import { PNG } from "pngjs";
import {
  type Capture,
  type CapturedPage,
  type CaptureOptions,
  MAX_TILES,
  PageUnreachable,
} from "./capture.ts";

const ENTITIES: Record<string, string> = {
  "&amp;": "&",
  "&lt;": "<",
  "&gt;": ">",
  "&quot;": '"',
  "&#39;": "'",
};

function titleOf(html: string): string {
  const match = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  if (!match) return "";
  return (match[1] ?? "").trim().replace(/&(?:amp|lt|gt|quot|#39);/g, (e) => ENTITIES[e] ?? e);
}

/** Deterministic and offline of any browser: fetches the page and paints one solid band per `<section`. */
export class ScriptedCapture implements Capture {
  readonly id = "scripted";
  readonly captured: string[] = [];
  readonly #fetch: typeof fetch;

  constructor(options: { fetch?: typeof fetch } = {}) {
    this.#fetch = options.fetch ?? globalThis.fetch;
  }

  async capture(url: string, { viewport }: CaptureOptions): Promise<Required<CapturedPage>> {
    this.captured.push(url);
    const response = await this.#fetch(url).catch((error) => {
      throw new PageUnreachable(url, error);
    });
    const html = await response.text();
    const headers: Record<string, string> = {};
    response.headers.forEach((value, name) => {
      headers[name.toLowerCase()] = value;
    });
    const sections = (html.match(/<section/gi) ?? []).length;
    const bands = Math.min(Math.max(sections, 1), MAX_TILES + 2);
    const { width, height } = viewport;
    const full = new PNG({ width, height: height * bands });
    for (let band = 0; band < bands; band++) {
      const digest = createHash("sha256").update(`${url}\n${html}\n${band}`).digest();
      for (let y = band * height; y < (band + 1) * height; y++) {
        for (let x = 0; x < width; x++) {
          const at = (y * width + x) * 4;
          full.data[at] = digest[0] ?? 0;
          full.data[at + 1] = digest[1] ?? 0;
          full.data[at + 2] = digest[2] ?? 0;
          full.data[at + 3] = 255;
        }
      }
    }
    const first = new PNG({ width, height });
    full.data.copy(first.data, 0, 0, width * height * 4);
    return {
      finalUrl: response.url || url,
      status: response.status,
      headers,
      html,
      title: titleOf(html),
      viewport: new Uint8Array(PNG.sync.write(first)),
      fullPage: new Uint8Array(PNG.sync.write(full)),
    };
  }
}
