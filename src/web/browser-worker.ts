import { json } from "node:stream/consumers";
import { chromium } from "playwright-core";
import { pageTiles } from "./capture.ts";
import { extractMarkdown } from "./extract.ts";

const { url, body, contentType, viewport, timeout, maxTiles } = (await json(process.stdin)) as {
  url: string;
  body: string;
  contentType: string;
  viewport: { width: number; height: number };
  timeout: number;
  maxTiles: number;
};
const browser = await chromium.launch({
  executablePath: "/browser/chrome-headless-shell",
  env: {},
  args: ["--disable-gpu"],
});
try {
  const context = await browser.newContext({ viewport, serviceWorkers: "block" });
  const page = await context.newPage();
  let initial = true;
  await context.route("**/*", async (route) => {
    const request = route.request();
    if (initial && request.isNavigationRequest() && request.frame() === page.mainFrame()) {
      initial = false;
      await route.fulfill({ body: Buffer.from(body, "base64"), contentType });
    } else await route.abort();
  });
  await page.goto(url, { waitUntil: "load", timeout });
  const html = await page.content();
  const title = await page.title();
  const shot = await page.screenshot();
  const full = await page.screenshot({ fullPage: true });
  const extracted = await extractMarkdown(html, url);
  const tiles = maxTiles ? pageTiles(full, viewport.height, maxTiles) : [];
  process.stdout.write(
    JSON.stringify({
      html,
      title,
      shot: shot.toString("base64"),
      full: full.toString("base64"),
      extracted,
      tiles: tiles.map((t) => Buffer.from(t).toString("base64")),
    }),
  );
} finally {
  await browser.close();
}
