import assert from "node:assert/strict";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { withDeadline } from "../../src/deadline.ts";
import { syncSource } from "../../src/sync-source.ts";
import { LocalIndex } from "../../src/local.ts";
import { ScriptedEmbedder } from "../../src/scripted.ts";
import { ScriptedCapture } from "../../src/web/scripted-capture.ts";
import { WEB_FIELDS, WEB_ORIGIN, webPageDir, webSource } from "../../src/web/source.ts";
import { cleanup, tempDir } from "../helpers/fixture.ts";
import { serveWeb, type WebFixture } from "../helpers/web.ts";

const viewport = { width: 32, height: 24 };
const dirs: string[] = [];
const locals: LocalIndex[] = [];

const article = (title: string, ...sections: [string, string][]) =>
  `<html><head><title>${title}</title></head><body><nav>Menu Sitemap Login</nav>` +
  `<article><h1>${title}</h1>${sections
    .map(
      ([h, p]) =>
        `<section><h2>${h}</h2><p>${p} ${"Lorem ipsum dolor sit amet. ".repeat(12)}</p></section>`,
    )
    .join("")}</article><footer>Copyright boilerplate</footer></body></html>`;

let web: WebFixture;
before(async () => {
  web = await serveWeb();
});
after(async () => {
  await web.close();
  for (const l of locals) await l.close();
  await cleanup(...dirs);
});

async function setup() {
  const dir = await tempDir("web-index");
  const stateDir = await tempDir("web-state");
  dirs.push(dir, stateDir);
  const index = await LocalIndex.open({
    dir,
    embedder: new ScriptedEmbedder(),
    fields: WEB_FIELDS,
  });
  locals.push(index);
  const capture = new ScriptedCapture();
  let made = 0;
  const skipped: [string, string][] = [];
  const make = (extra: Partial<Parameters<typeof webSource>[0]> = {}) =>
    webSource({
      capture: () => {
        made++;
        return capture;
      },
      stateDir,
      viewport,
      onSkip: (url, why) => skipped.push([url, why]),
      ...extra,
    });
  return { index, dir, stateDir, capture, skipped, made: () => made, make };
}

function reset(pages: WebFixture["pages"]) {
  for (const k of Object.keys(web.pages)) delete web.pages[k];
  Object.assign(web.pages, pages);
  web.requests.length = 0;
  delete web.robots.text;
  delete web.robots.status;
  web.sitemap.on = false;
}

describe("a web source", () => {
  it("reads a page as the browser gave it, and keeps all of one with no clear article", async () => {
    const links = ["Timetable", "Moorings"].map((w) => `<li><a href="/${w}">${w}</a></li>`);
    reset({
      "/a": {
        html: article("Café", ["Menu", "crème brûlée"]).replace(
          "<head>",
          '<head><meta charset="windows-1252">',
        ),
      },
      "/links": { html: `<title>Harbour</title><ul>${links.join("")}</ul>` },
    });
    const { make } = await setup();
    const [cafe, harbour] = await make({ urls: [web.url("/a"), web.url("/links")] }).list();
    assert.match(cafe?.text ?? "", /crème brûlée/);
    assert.doesNotMatch(cafe?.text ?? "", /Copyright|Sitemap/);
    assert.match(harbour?.text ?? "", /Timetable[\s\S]*Moorings/);
  });

  it("lists the pages of a URL file and a sitemap and follows no links", async () => {
    reset({
      "/a": { html: `${article("Alpha", ["One", "alpha words"])}<a href="/linked">more</a>` },
      "/b": { html: article("Beta", ["One", "beta words"]), lastmod: "2026-01-01" },
      "/linked": { html: article("Linked", ["One", "linked words"]) },
    });
    const s = await setup();
    const file = join(s.stateDir, "urls.txt");
    await writeFile(file, `${web.url("/a")}\n# c\n${web.url("/b")}\n`);
    const docs = await s.make({ urlFile: file }).list();
    assert.deepEqual(
      docs.map((d) => d.id),
      [web.url("/a"), web.url("/b")],
    );
    web.sitemap.on = true;
    const mapped = await s.make({ sitemap: web.url("/sitemap.xml") }).list();
    assert.equal(mapped.length, 3);
    const mapOnly = new Set(mapped.map((d) => d.id));
    assert.ok(mapOnly.has(web.url("/linked")));
    // /linked was requested only while the sitemap listed it, never from the first listing.
    const before = web.requests.filter((r) => r.path === "/linked");
    assert.equal(before.length, 2);
    web.requests.length = 0;
    await s.make({ urls: [web.url("/a")] }).list();
    assert.ok(!web.requests.some((r) => r.path === "/linked"));
  });

  it("makes one document per page with fields, anchored text and image views", async () => {
    reset({
      "/guide": {
        html: article(
          "Guide",
          ["Setup", "kettle words"],
          ["Usage", "teapot words"],
          ["End", "samovar words"],
        ),
      },
    });
    const s = await setup();
    const url = web.url("/guide");
    const source = s.make({ urls: [url] });
    const [doc] = await source.list();
    assert.equal(doc?.id, url);
    assert.equal(doc?.uri, url);
    assert.equal(doc?.fields?.title, "Guide");
    assert.equal(doc?.fields?.host, new URL(url).host);
    assert.equal(doc?.fields?.finalUrl, url);
    assert.ok(doc?.fields?.capturedAt);
    assert.ok(doc?.text?.includes("kettle words"));
    assert.ok(!doc?.text?.includes("Menu Sitemap"));
    assert.ok(!doc?.text?.includes("Copyright boilerplate"));

    const loaded = await source.load(doc as NonNullable<typeof doc>);
    const text = loaded.views.filter((v) => v.kind === "text");
    assert.ok(text.length > 0);
    assert.ok(text.every((v) => v.anchor && "section" in v.anchor));
    const images = loaded.views.filter((v) => v.kind === "image").map((v) => v.view);
    assert.deepEqual(images, ["viewport", "tile1", "tile2", "tile3"]);

    await syncSource(s.index, source);
    const byWords = await s.index.find({ words: "samovar" });
    assert.equal(byWords.hits[0]?.id, url);
    const tile2 = await readFile(join(webPageDir(s.stateDir, url), "tile2.png"));
    const byImage = await s.index.find({ like: { image: tile2.toString("base64") } });
    assert.equal(byImage.hits[0]?.id, url);
    assert.equal(byImage.hits[0]?.view, "tile2");
    assert.equal(byImage.hits[0]?.provenance.origin, WEB_ORIGIN);
  });

  it("keeps captures in the state directory and nowhere else", async () => {
    reset({ "/p": { html: article("P", ["A", "alpha"], ["B", "beta"]) } });
    const s = await setup();
    const url = web.url("/p");
    const source = s.make({ urls: [url] });
    const before = new Set(await readdir(s.dir, { recursive: true }));
    await syncSource(s.index, source);
    const dir = webPageDir(s.stateDir, url);
    const files = (await readdir(dir)).sort();
    assert.deepEqual(files, ["page.json", "page.md", "tile1.png", "tile2.png", "viewport.png"]);
    const page = await s.capture.capture(url, { viewport });
    assert.deepEqual(new Uint8Array(await readFile(join(dir, "viewport.png"))), page.viewport);
    const stored = (await readdir(s.stateDir, { recursive: true })).filter((f) =>
      f.startsWith("web"),
    );
    assert.ok(stored.length > 0);
    const after = (await readdir(s.dir, { recursive: true })).filter((f) => !before.has(f));
    assert.ok(after.every((f) => !f.endsWith(".png")));
  });

  it("starts no capture when the ETag is unchanged, and recaptures when it changes", async () => {
    reset({ "/e": { html: article("E", ["A", "oldwords"]), etag: '"v1"' } });
    const s = await setup();
    const url = web.url("/e");
    await syncSource(s.index, s.make({ urls: [url] }));
    assert.equal(s.capture.captured.length, 1);
    web.requests.length = 0;
    const [first] = await s.make({ urls: [url] }).list();
    assert.equal(s.capture.captured.length, 1);
    assert.equal(web.requests.find((r) => r.path === "/e")?.headers["if-none-match"], '"v1"');
    assert.ok(first?.text?.includes("oldwords"));

    web.pages["/e"] = { html: article("E", ["A", "newwords"]), etag: '"v2"' };
    await syncSource(s.index, s.make({ urls: [url] }));
    assert.equal(s.capture.captured.length, 2);
    assert.equal((await s.index.find({ words: "newwords" })).hits[0]?.id, url);
    assert.ok(
      !(await s.index.find({ words: "oldwords" })).hits.some((h) => h.text?.includes("oldwords")),
    );
  });

  it("does not build the capture when nothing changed", async () => {
    reset({ "/n": { html: article("N", ["A", "same"]), etag: '"n1"' } });
    const s = await setup();
    await s.make({ urls: [web.url("/n")] }).list();
    assert.equal(s.made(), 1);
    await s.make({ urls: [web.url("/n")] }).list();
    assert.equal(s.made(), 1);
  });

  it("lets lastmod decide for a sitemap page without validators", async () => {
    reset({ "/m": { html: article("M", ["A", "first"]), lastmod: "2026-01-01" } });
    web.sitemap.on = true;
    const s = await setup();
    const opts = { sitemap: web.url("/sitemap.xml") };
    await s.make(opts).list();
    await s.make(opts).list();
    assert.equal(s.capture.captured.length, 1);
    web.pages["/m"] = { html: article("M", ["A", "second"]), lastmod: "2026-02-01" };
    const [doc] = await s.make(opts).list();
    assert.equal(s.capture.captured.length, 2);
    assert.ok(doc?.text?.includes("second"));
  });

  it("lets a text hash decide for a page with no validators", async () => {
    reset({ "/h": { html: `<!-- v1 -->${article("H", ["A", "stable"])}` } });
    const s = await setup();
    const opts = { urls: [web.url("/h")] };
    await s.make(opts).list();
    web.pages["/h"] = { html: `<!-- v2 --><script>1</script>${article("H", ["A", "stable"])}` };
    await s.make(opts).list();
    assert.equal(s.capture.captured.length, 1);
    web.pages["/h"] = { html: article("H", ["A", "changed"]) };
    await s.make(opts).list();
    assert.equal(s.capture.captured.length, 2);
  });

  it("captures every page again when forced", async () => {
    reset({
      "/f1": { html: article("F1", ["A", "one"]), etag: '"1"' },
      "/f2": { html: article("F2", ["A", "two"]) },
    });
    const s = await setup();
    const urls = [web.url("/f1"), web.url("/f2")];
    await s.make({ urls }).list();
    await s.make({ urls, force: true }).list();
    assert.equal(s.capture.captured.length, 4);
  });

  it("records the text hash on a forced run, so the next run captures nothing new", async () => {
    reset({ "/n": { html: article("N", ["A", "no validators"]) } });
    const s = await setup();
    const urls = [web.url("/n")];
    await s.make({ urls, force: true }).list();
    const meta = JSON.parse(
      await readFile(join(webPageDir(s.stateDir, urls[0] ?? ""), "page.json"), "utf8"),
    ) as { textHash?: string };
    assert.match(meta.textHash ?? "", /^[0-9a-f]{64}$/);
    await s.make({ urls }).list();
    assert.equal(s.capture.captured.length, 1);
  });

  it("keeps the stored capture listed when the page answers 5xx", async () => {
    reset({ "/busy": { html: article("Busy", ["A", "busy words"]) } });
    const s = await setup();
    const urls = [web.url("/busy"), web.url("/new")];
    web.pages["/new"] = { html: "down", status: 503 };
    const first = await s.make({ urls }).list();
    assert.deepEqual(
      first.map((d) => d.id),
      [urls[0]],
    );
    assert.deepEqual(s.skipped, [[urls[1], "HTTP 503"]]);
    web.pages["/busy"] = { html: "down", status: 503 };
    s.skipped.length = 0;
    const docs = await s.make({ urls }).list();
    assert.deepEqual(
      docs.map((d) => [d.id, d.version]),
      [[urls[0], first[0]?.version]],
    );
    assert.deepEqual(s.skipped, [
      [urls[0], "HTTP 503, stored capture kept"],
      [urls[1], "HTTP 503"],
    ]);
  });

  it("keeps the stored capture of a page that is busy or cannot be reached, and goes on", async () => {
    const paths = ["/busy", "/down", "/lost", "/closed", "/well"];
    reset(Object.fromEntries(paths.map((p) => [p, { html: article(p, ["A", "words"]) }])));
    const s = await setup();
    const urls = paths.map((p) => web.url(p));
    assert.equal((await s.make({ urls }).list()).length, 5);

    web.pages["/busy"] = { html: "slow down", status: 429 };
    web.pages["/closed"] = { html: "no", status: 403 };
    const lose = (path: string) =>
      (async (input, init) => {
        if (String(input) === web.url(path)) throw new TypeError("fetch failed");
        return fetch(input, init);
      }) as typeof fetch;
    const capture = () => new ScriptedCapture({ fetch: lose("/lost") });
    web.pages["/lost"] = { html: article("Changed", ["A", "new words"]) };
    const docs = await s.make({ urls, capture, fetch: lose("/down") }).list();
    assert.deepEqual(
      docs.map((d) => d.id),
      ["/busy", "/down", "/lost", "/well"].map((p) => web.url(p)),
    );
    assert.deepEqual(s.skipped, [
      [urls[0], "HTTP 429, stored capture kept"],
      [urls[1], "unreachable, stored capture kept"],
      [urls[2], "unreachable, stored capture kept"],
      [urls[3], "HTTP 403"],
    ]);

    // A run that is ended is not a page that cannot be reached.
    const stop = new AbortController();
    const ended = withDeadline({ signal: stop.signal }, () =>
      s
        .make({
          urls,
          fetch: async () => {
            stop.abort();
            throw new TypeError("fetch failed");
          },
          robots: false,
        })
        .list(),
    );
    await assert.rejects(ended, { code: "deadline_exceeded" });
  });

  it("keeps the stored capture listed when robots.txt is unavailable", async () => {
    reset({ "/r": { html: article("R", ["A", "robots words"]) } });
    const s = await setup();
    const urls = [web.url("/r")];
    const first = await s.make({ urls }).list();
    web.robots.status = 503;
    web.requests.length = 0;
    const docs = await s.make({ urls }).list();
    assert.deepEqual(
      docs.map((d) => [d.id, d.version]),
      [[urls[0], first[0]?.version]],
    );
    assert.deepEqual(s.skipped, [[urls[0], "robots.txt unavailable, stored capture kept"]]);
    assert.ok(!web.requests.some((r) => r.path === "/r"));
    assert.equal(s.capture.captured.length, 1);
    const fresh = await setup();
    assert.deepEqual(await fresh.make({ urls }).list(), []);
    assert.deepEqual(fresh.skipped, [[urls[0], "robots.txt unavailable"]]);
  });

  it("honours robots.txt unless overridden", async () => {
    reset({
      "/open": { html: article("Open", ["A", "open"]) },
      "/private/x": { html: article("Private", ["A", "secret"]) },
    });
    web.robots.text = "User-agent: *\nDisallow: /private/\n";
    const s = await setup();
    const urls = [web.url("/open"), web.url("/private/x")];
    const docs = await s.make({ urls }).list();
    assert.deepEqual(
      docs.map((d) => d.id),
      [urls[0]],
    );
    assert.deepEqual(s.skipped, [[urls[1], "robots.txt"]]);
    assert.ok(!web.requests.some((r) => r.path === "/private/x"));
    const all = await s.make({ urls, robots: false }).list();
    assert.equal(all.length, 2);
  });

  it("skips a page answering 404", async () => {
    reset({
      "/gone": { html: "nope", status: 404 },
      "/ok": { html: article("Ok", ["A", "fine"]) },
    });
    const s = await setup();
    const docs = await s.make({ urls: [web.url("/gone"), web.url("/ok")] }).list();
    assert.deepEqual(
      docs.map((d) => d.id),
      [web.url("/ok")],
    );
    assert.deepEqual(s.skipped, [[web.url("/gone"), "HTTP 404"]]);
  });
});
