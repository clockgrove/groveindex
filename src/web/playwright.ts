import { GroveIndexError } from "../errors.ts";
import type { Capture, CapturedPage, CaptureOptions } from "./capture.ts";

interface PageLike {
  goto(
    url: string,
    options: { waitUntil: "load"; timeout: number },
  ): Promise<{ status(): number; headers(): Record<string, string> } | null>;
  content(): Promise<string>;
  title(): Promise<string>;
  screenshot(options: { type: "png"; fullPage?: boolean }): Promise<Uint8Array>;
  url(): string;
}

interface ContextLike {
  newPage(): Promise<PageLike>;
  close(): Promise<void>;
}

export interface BrowserLike {
  newContext(options: { viewport: { width: number; height: number } }): Promise<ContextLike>;
  close(): Promise<void>;
}

export interface ChromiumLike {
  launch(options: { headless: boolean; channel?: string }): Promise<BrowserLike>;
  connect(wsEndpoint: string): Promise<BrowserLike>;
  connectOverCDP(endpointURL: string): Promise<BrowserLike>;
}

export interface PlaywrightCaptureOptions {
  /** A browser channel to launch instead of the headless shell, e.g. "chrome" for an installed Chrome. */
  channel?: string;
  /** A Playwright browser server's WebSocket endpoint (`chromium.connect`). */
  connect?: string;
  /** A Chrome DevTools Protocol endpoint (`chromium.connectOverCDP`). */
  connectOverCDP?: string;
  /** Tests pass a stand-in; playwright-core's `chromium` when absent. */
  chromium?: ChromiumLike;
  /** The navigation timeout; 30 s when absent. */
  timeoutMs?: number;
}

export function playwrightCapture(options: PlaywrightCaptureOptions = {}): Capture {
  const { channel, connect, connectOverCDP } = options;
  if ([channel, connect, connectOverCDP].filter((v) => v !== undefined).length > 1) {
    throw new GroveIndexError(
      "invalid_input",
      "Choose one of channel, connect and connectOverCDP.",
    );
  }
  const timeout = options.timeoutMs ?? 30_000;
  let started: Promise<BrowserLike> | undefined;

  async function start(): Promise<BrowserLike> {
    const chromium =
      options.chromium ?? ((await import("playwright-core")).chromium as unknown as ChromiumLike);
    const remote = connect ?? connectOverCDP;
    try {
      if (connect !== undefined) return await chromium.connect(connect);
      if (connectOverCDP !== undefined) return await chromium.connectOverCDP(connectOverCDP);
      return await chromium.launch(
        channel === undefined ? { headless: true } : { headless: true, channel },
      );
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      if (remote !== undefined) {
        throw new GroveIndexError(
          "browser_missing",
          `Could not connect to the browser at ${remote}: ${detail}`,
          {
            hint: "Check that the browser is running and the endpoint is reachable.",
            cause: error,
          },
        );
      }
      throw new GroveIndexError(
        "browser_missing",
        `Could not launch ${channel === undefined ? "the Chromium headless shell" : `the "${channel}" browser`}: ${detail}`,
        {
          hint: "Run `gidx setup web`, or choose an installed Chrome with `gidx setup web --channel chrome`.",
          cause: error,
        },
      );
    }
  }

  return {
    id: "playwright",
    async capture(url: string, { viewport }: CaptureOptions): Promise<CapturedPage> {
      started ??= start();
      let browser: BrowserLike;
      try {
        browser = await started;
      } catch (error) {
        started = undefined;
        throw error;
      }
      const context = await browser.newContext({ viewport });
      try {
        const page = await context.newPage();
        const response = await page.goto(url, { waitUntil: "load", timeout });
        const html = await page.content();
        const title = await page.title();
        const shot = await page.screenshot({ type: "png" });
        const full = await page.screenshot({ type: "png", fullPage: true });
        return {
          finalUrl: page.url(),
          status: response?.status() ?? 0,
          headers: response?.headers() ?? {},
          html,
          title,
          viewport: new Uint8Array(shot),
          fullPage: new Uint8Array(full),
        };
      } finally {
        await context.close();
      }
    },
    async close(): Promise<void> {
      const pending = started;
      started = undefined;
      if (pending) await (await pending).close();
    },
  };
}
