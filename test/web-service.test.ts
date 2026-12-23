import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, before, beforeEach, describe, it } from "node:test";
import { contextDevCapture, type PageCapture } from "@clockgrove/groveconvert/capture";
import { PNG } from "pngjs";
import { main } from "../src/cli.ts";
import type { GroveIndexError } from "../src/errors.ts";
import {
  closeIndex,
  folderStatus,
  indexWeb,
  openSurfaceIndex,
  pendingWeb,
} from "../src/surface.ts";
import { cleanup, tempDir } from "./helpers/fixture.ts";
import { serveWeb, type WebFixture } from "./helpers/web.ts";

/** GroveConvert sends a service only public addresses, so the pages have one that leads to the local site. */
const SITE = "https://site.example";
const KEY_VAR = "GIDX_CAPTURE_KEY";
const dirs: string[] = [];
const realFetch = globalThis.fetch;

let web: WebFixture;
let api: Server;
let apiUrl = "";
/** The addresses the stand-in service was asked for, and how it answers one other than with the page. */
const asked: string[] = [];
let answer: (path: string) => { status?: number; body: unknown } | undefined = () => undefined;
let pictures = true;

const html = (title: string, words: string) =>
  `<html><head><title>${title}</title></head><body><article><h1>${title}</h1><p>${words} ${"Lorem ipsum dolor sit amet. ".repeat(12)}</p></article></body></html>`;

/** A full page of 1280 by 1000 pixels: one screen of 800, and 200 more. */
const picture = `data:image/png;base64,${PNG.sync.write(new PNG({ width: 1280, height: 1000 })).toString("base64")}`;

before(async () => {
  process.env[KEY_VAR] = process.env.CONTEXT_API_KEY = "test-key";
  web = await serveWeb();
  api = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const { url, formats } = JSON.parse(Buffer.concat(chunks).toString());
    asked.push(url);
    const { pathname } = new URL(url);
    const page = web.pages[pathname]?.html;
    const reply: { status?: number; body: unknown } = answer(pathname) ?? {
      body: {
        url,
        html: { success: true, data: page },
        metadata: { title: /<title>(.*)<\/title>/.exec(page ?? "")?.[1] },
        ...(formats.screenshot && pictures && { screenshot: { success: true, data: picture } }),
      },
    };
    res.writeHead(reply.status ?? 200, { "content-type": "application/json" });
    res.end(JSON.stringify(reply.body));
  });
  await new Promise<void>((resolve) => api.listen(0, "127.0.0.1", resolve));
  apiUrl = `http://127.0.0.1:${(api.address() as AddressInfo).port}/`;
  globalThis.fetch = (input, init) => {
    const url = String(input);
    if (url.startsWith(SITE)) return realFetch(web.url(url.slice(SITE.length)), init);
    return url.startsWith("https://api.context.dev/")
      ? realFetch(apiUrl, init)
      : realFetch(input, init);
  };
});
after(async () => {
  globalThis.fetch = realFetch;
  delete process.env[KEY_VAR];
  delete process.env.CONTEXT_API_KEY;
  await web.close();
  api.close();
  await cleanup(...dirs);
});
beforeEach(() => {
  for (const k of Object.keys(web.pages)) delete web.pages[k];
  web.requests.length = asked.length = 0;
  delete web.robots.text;
  answer = () => undefined;
  pictures = true;
});

async function setup(t: { after(fn: () => Promise<void>): void }) {
  const [dir, state] = [await tempDir("web-service"), await tempDir("web-service-state")];
  dirs.push(dir, state);
  const index = await openSurfaceIndex({ index: dir, folder: dir, state, embedder: "scripted" });
  t.after(() => closeIndex(index));
  const service = contextDevCapture({ keyEnv: KEY_VAR });
  const options = (paths: string[], captureWith: PageCapture = service) => ({
    urls: paths.map((p) => SITE + p),
    state,
    captureWith,
    retention: "provider-terms" as const,
  });
  const ids = async () => (await index.list({})).documents.map((d) => d.id).sort();
  return { index, dir, state, service, options, ids };
}

const refusal = { status: 401, body: { error_code: "UNAUTHORIZED", message: "Bad key" } };
const spent = { status: 402, body: { error_code: "USAGE_EXCEEDED", message: "No credits left" } };

describe("pages captured by a named service", () => {
  it("are counted with their price by pending, which asks the service for none", async (t) => {
    web.pages["/a"] = { html: html("A", "alpha words"), etag: '"a"' };
    web.pages["/b"] = { html: html("B", "beta words") };
    web.pages["/private"] = { html: html("P", "secret words") };
    web.robots.text = "User-agent: *\nDisallow: /private\n";
    const s = await setup(t);
    const all = s.options(["/a", "/b", "/private"]);

    const first = await pendingWeb(s.index, all);
    const ids = [`${SITE}/a`, `${SITE}/b`];
    assert.deepEqual(first.capture, { service: "context-dev", pages: 2, price: "unknown", ids });
    assert.deepEqual(first.needed, ids);
    assert.deepEqual(first.skipped, [{ url: `${SITE}/private`, reason: "robots.txt" }]);
    const quote = { usd: 0.25, source: "https://prices.example", read: "2026-12-01" };
    const priced = await pendingWeb(s.index, {
      ...all,
      captureWith: { ...s.service, price: quote },
    });
    assert.deepEqual(priced.capture?.price, { usd: 0.5 });
    assert.deepEqual(asked, []);

    await indexWeb(s.index, s.options(["/a"]));
    assert.deepEqual((await pendingWeb(s.index, all)).capture?.ids, [`${SITE}/b`]);
    assert.deepEqual(asked, [`${SITE}/a`]);
  });

  it("are indexed although the site answers GroveIndex 403, with the first screen cut from the page", async (t) => {
    web.pages["/walled"] = { html: html("Walled", "heron words"), status: 403 };
    const s = await setup(t);
    const r = await indexWeb(s.index, s.options(["/walled"]));
    assert.deepEqual(r.skipped, []);
    const hit = (await s.index.find({ words: "heron" })).hits[0];
    assert.equal(hit?.id, `${SITE}/walled`);
    assert.equal(hit?.fields.title, "Walled");
    assert.equal(hit?.provenance.via, "context-dev");
    const [page = ""] = await readdir(join(s.state, "web", "pages"));
    const files = (await readdir(join(s.state, "web", "pages", page))).sort();
    assert.deepEqual(files, ["page.json", "page.md", "tile1.png", "tile2.png", "viewport.png"]);

    const { captureServices } = await folderStatus(s.index, s.dir, { state: s.state });
    assert.deepEqual(captureServices, [
      { id: "context-dev", leavesMachine: true, retention: "provider-terms" },
    ]);
  });

  it("are indexed by their text when they come without a picture", async (t) => {
    pictures = false;
    web.pages["/plain"] = { html: html("Plain", "kettle words") };
    const s = await setup(t);
    const r = await indexWeb(s.index, s.options(["/plain"]));
    assert.equal(r.embeddedImages, 0);
    assert.equal((await s.index.find({ words: "kettle" })).hits[0]?.id, `${SITE}/plain`);
  });

  it("stay indexed when the key is refused or the quota is spent, and none is paid for twice", async (t) => {
    const s = await setup(t);
    for (const p of ["/a", "/b", "/c"])
      web.pages[p] = { html: html(p, `first${p.slice(1)}`), status: 403 };
    await indexWeb(s.index, s.options(["/a", "/b"]));
    const before = await s.ids();
    assert.equal(before.length, 2);

    answer = () => refusal;
    await assert.rejects(indexWeb(s.index, { ...s.options(["/a", "/b"]), rebuild: true }), {
      code: "credential_missing",
    });
    assert.deepEqual(await s.ids(), before);

    answer = (path) => (path === "/b" ? spent : undefined);
    await assert.rejects(indexWeb(s.index, s.options(["/a", "/b", "/c"])), (e: GroveIndexError) => {
      assert.equal(e.code, "rate_limited");
      assert.equal(e.details.url, `${SITE}/b`);
      return true;
    });
    assert.deepEqual(await s.ids(), before);
    assert.equal((await s.index.find({ words: "firsta" })).hits[0]?.id, `${SITE}/a`);

    // The run that failed had captured /a, so the next one starts at /b.
    answer = () => undefined;
    asked.length = 0;
    await indexWeb(s.index, s.options(["/a", "/b", "/c"]));
    assert.deepEqual(asked, [`${SITE}/b`, `${SITE}/c`]);
    assert.equal((await s.ids()).length, 3);
  });

  it("are left out only for the site's own refusal", async (t) => {
    const s = await setup(t);
    const paths = ["/gone", "/blocked", "/down", "/slow"];
    for (const p of paths) web.pages[p] = { html: html(p, "words"), status: 403 };
    await indexWeb(s.index, s.options(paths));
    const fault = (error_code: string) => ({
      body: { html: { success: false, error_code, message: "No page" } },
    });
    const faults: Record<string, ReturnType<typeof fault>> = {
      "/blocked": fault("WEBSITE_BLOCKED"),
      "/down": fault("WEBSITE_ACCESS_ERROR"),
      "/slow": fault("TIMEOUT"),
      "/new-slow": fault("TIMEOUT"),
    };
    answer = (path) => faults[path];
    delete web.pages["/gone"];
    web.pages["/new-slow"] = { html: "", status: 403 };
    const r = await indexWeb(s.index, s.options([...paths, "/new-slow"]));
    assert.deepEqual(
      r.skipped.map(({ url, reason }) => [url.slice(SITE.length), reason]),
      [
        ["/gone", "HTTP 404"],
        ["/blocked", "context-dev: blocked"],
        ["/down", "context-dev: unreachable, stored capture kept"],
        ["/slow", "context-dev: timeout, stored capture kept"],
        ["/new-slow", "context-dev: timeout"],
      ],
    );
    assert.deepEqual(await s.ids(), [`${SITE}/down`, `${SITE}/slow`]);
  });

  it("need their service's retention terms accepted, before any request", async (t) => {
    web.pages["/a"] = { html: html("A", "alpha") };
    const s = await setup(t);
    const { retention: _, ...unaccepted } = s.options(["/a"]);
    await assert.rejects(indexWeb(s.index, unaccepted), { code: "invalid_input" });
    assert.deepEqual([asked, web.requests], [[], []]);
  });

  it("are counted, captured and reported by gidx", async () => {
    web.pages["/a"] = { html: html("A", "alpha words"), status: 403 };
    const [dir, state] = [await tempDir("web-service-cli"), await tempDir("web-service-cli")];
    dirs.push(dir, state);
    const urls = join(state, "urls.txt");
    await writeFile(urls, `${SITE}/a\n`);
    const gidx = async (...args: string[]) => {
      const out: string[] = [];
      const io = { stdout: (x: string) => out.push(x), stderr: (x: string) => out.push(x) };
      const common = ["--embedder", "scripted", "--state", state, "--folder", dir];
      const code = await main([...args, ...common, "--index", join(dir, "index")], io);
      return { code, text: out.join("") };
    };
    const index = ["index", "--urls", urls, "--capture-with", "context-dev"];
    const counted = await gidx(...index, "--dry-run");
    assert.equal(counted.text, "to capture: 1 pages with context-dev at an unknown price\n");
    const refused = await gidx(...index);
    assert.equal(refused.code, 1);
    assert.match(refused.text, /--allow-retention/);
    assert.deepEqual(asked, []);
    const done = await gidx(...index, "--allow-retention");
    assert.match(done.text, /^indexed: 1 written/);
    assert.match(
      (await gidx("status")).text,
      /^capture service context-dev: page addresses leave this machine, retention provider-terms$/m,
    );
  });
});
