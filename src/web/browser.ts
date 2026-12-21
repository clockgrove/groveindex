import { dirname, extname, join } from "node:path";
import { GroveIndexError } from "../errors.ts";
import { nodeRuntime, runSandbox } from "../sandbox.ts";
import type { FetchedPage, ProcessedPage, Viewport } from "./capture.ts";
import type { PlaywrightCaptureOptions } from "./playwright.ts";

async function installedShell() {
  const { chromium } = await import("playwright-core");
  const { BASELINE_PINS } = await import("../baseline.ts");
  // Playwright's public executablePath reports full Chrome in the same cache.
  const build = BASELINE_PINS.browser.builds["linux-" + process.arch];
  return build && join(dirname(chromium.executablePath()), "../..", build.executable);
}

export async function renderInSandbox(
  options: PlaywrightCaptureOptions,
  input: FetchedPage | string,
  viewport: Viewport,
  maxTiles: number,
): Promise<ProcessedPage> {
  try {
    if (
      options.channel !== undefined ||
      options.connect !== undefined ||
      options.connectOverCDP !== undefined
    ) {
      throw new GroveIndexError(
        "decode_failed",
        "Server capture requires the local Chromium headless shell.",
      );
    }
    const url = typeof input === "string" ? input : input.url;
    if (!/^https?:$/.test(new URL(url).protocol)) throw new Error("Expected an HTTP page");
    const timeout = options.timeoutMs ?? 30_000;
    let document: FetchedPage;
    if (typeof input === "string") {
      const response = await fetch(url, { signal: AbortSignal.timeout(timeout || 30_000) });
      document = {
        url: response.url,
        body: await response.text(),
        headers: Object.fromEntries(response.headers),
        status: response.status,
      };
    } else document = input;
    const shell = options.executablePath ?? (await installedShell());
    if (!shell) throw new Error("Unsupported platform");
    const runtime = nodeRuntime(
      ["web/browser-worker", "web/capture", "web/extract", "errors"],
      ["playwright-core", "pngjs", "linkedom", "defuddle"],
    );
    runtime.files.push([shell, "/browser/chrome-headless-shell"]);
    for (const name of [
      "headless_command_resources.pak",
      "headless_lib_data.pak",
      "headless_lib_strings.pak",
      "icudtl.dat",
      "locales",
      "v8_context_snapshot.bin",
    ]) {
      runtime.files.push([join(dirname(shell), name), "/browser/" + name]);
    }
    const { code, stderr, stdout } = await runSandbox(
      process.execPath,
      [
        "--disable-wasm-trap-handler",
        "--wasm-max-mem-pages=4096",
        "--v8-pool-size=1",
        "/app/src/web/browser-worker" + extname(import.meta.filename),
      ],
      {
        browser: true,
        runtime,
        timeoutMs: timeout + 30_000,
        stdin: Buffer.from(
          JSON.stringify({ url: document.url, body: document.body, viewport, timeout, maxTiles }),
        ),
      },
    );
    if (code) throw new Error(stderr);
    const { html, title, shot, full, extracted, tiles } = JSON.parse(
      Buffer.from(stdout).toString(),
    );
    if (
      typeof html !== "string" ||
      typeof title !== "string" ||
      typeof extracted?.title !== "string" ||
      typeof extracted.markdown !== "string" ||
      !Array.isArray(tiles) ||
      tiles.length > maxTiles
    )
      throw new Error("Invalid browser result");
    const png = (s: unknown) => {
      if (typeof s !== "string" || !s.startsWith("iVBORw0KGgo"))
        throw new Error("Invalid browser PNG");
      return Buffer.from(s, "base64");
    };
    return {
      page: {
        finalUrl: document.url,
        status: document.status,
        headers: document.headers,
        html,
        title,
        viewport: png(shot),
        fullPage: png(full),
      },
      extracted,
      tiles: tiles.map(png),
    };
  } catch (cause) {
    if (cause instanceof GroveIndexError) throw cause;
    throw new GroveIndexError("decode_failed", "Could not render page in sandbox.", { cause });
  }
}
