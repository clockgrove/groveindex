import { access } from "node:fs/promises";
import { missingPiece } from "../pieces.ts";
import { GroveIndexError } from "../errors.ts";
import { inServer } from "../sandbox.ts";
import { renderInSandbox } from "./browser.ts";
import { serverCapture, type Capture, type CapturedPage, type CaptureOptions } from "./capture.ts";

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
  launch(options: {
    headless: boolean;
    channel?: string;
    executablePath?: string;
  }): Promise<BrowserLike>;
  connect(wsEndpoint: string): Promise<BrowserLike>;
  connectOverCDP(endpointURL: string): Promise<BrowserLike>;
}

export interface PlaywrightCaptureOptions {
  /** A browser channel to launch instead of the headless shell, e.g. "chrome" for an installed Chrome. */
  channel?: string;
  /** The installed headless shell to launch (`browserExecutable`); Playwright's own lookup when absent. */
  executablePath?: string;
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
    const shell = channel === undefined && remote === undefined;
    const missing = (detail: string, cause?: unknown): GroveIndexError => {
      const piece = missingPiece("browser");
      return new GroveIndexError(
        "browser_missing",
        `The browser (headless Chromium shell) is not available: ${detail} ${piece.fix}`,
        {
          hint: "Run `gidx setup`, or choose an installed Chrome with `gidx setup --channel chrome`.",
          details: piece.details,
          ...(cause !== undefined && { cause }),
        },
      );
    };
    if (shell && options.executablePath !== undefined) {
      const present = await access(options.executablePath).then(
        () => true,
        () => false,
      );
      if (!present) throw missing(`${options.executablePath} does not exist.`);
    }
    try {
      if (connect !== undefined) return await chromium.connect(connect);
      if (connectOverCDP !== undefined) return await chromium.connectOverCDP(connectOverCDP);
      return await chromium.launch(
        channel !== undefined
          ? { headless: true, channel }
          : options.executablePath !== undefined
            ? { headless: true, executablePath: options.executablePath }
            : { headless: true },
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
      if (shell) throw missing(detail, error);
      throw new GroveIndexError(
        "browser_missing",
        `Could not launch ${channel === undefined ? "the Chromium headless shell" : `the "${channel}" browser`}: ${detail}`,
        {
          hint: "Run `gidx setup --channel <name>` to choose another installed browser.",
          cause: error,
        },
      );
    }
  }

  return {
    id: "playwright",
    [serverCapture]: (document, viewport, maxTiles) =>
      renderInSandbox(options, document, viewport, maxTiles),
    async capture(url: string, { viewport }: CaptureOptions): Promise<CapturedPage> {
      if (inServer()) {
        return (await renderInSandbox(options, url, viewport, 0)).page;
      }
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
