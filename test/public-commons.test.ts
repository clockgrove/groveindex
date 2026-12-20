import assert from "node:assert/strict";
import { test } from "node:test";
import { GroveIndexError } from "../src/errors.ts";
import { commonsProvider, plain } from "../src/public/commons.ts";
import { PUBLIC_USER_AGENT, type PublicContext } from "../src/public/provider.ts";
import { fixture, startPublicServer } from "./helpers/public-server.ts";

const ctx: PublicContext = { fetch: (_p, url, init) => fetch(url, init) };
interface FixturePage {
  pageid: number;
  imageinfo: { thumburl: string; url: string; descriptionurl: string }[];
}
const PAGES = (JSON.parse(fixture("commons/search.json")) as { query: { pages: FixturePage[] } })
  .query.pages;
const info = (id: number) => (PAGES.find((p) => p.pageid === id) as FixturePage).imageinfo[0];
const thumbPath = (id: number) =>
  new URL((info(id)?.thumburl ?? "").replace("{{base}}", "http://x")).pathname;
const thumbOf = (base: string, id: number) => (info(id)?.thumburl ?? "").replace("{{base}}", base);
const LONG_TITLE =
  "Triumphs and wonders of the 19th century, the true mirror of a phenomenal era, a volume of original, entertaining and instructive historic and descriptive writings, showing the many and marvellous (14803464853)";
const IDS = [25000905, 12066819, 874043, 42106264];

const start = () =>
  startPublicServer([
    { path: "/w/api.php", body: fixture("commons/search.json") },
    ...IDS.map((id) => ({
      path: thumbPath(id),
      contentType: "text/plain",
      body: `caption ${id}`,
      delayMs: 30,
    })),
  ]);
const providerFor = (base: string) =>
  commonsProvider({ env: { GIDX_COMMONS_URL: `${base}/w/api.php` } });

test("search returns candidates in index order with licence and attribution", async () => {
  const server = await start();
  try {
    const found = await providerFor(server.base).search(
      { words: "stone bridge fog", limit: 10 },
      ctx,
    );
    const base = server.base;
    const common = (id: number) => ({
      id: String(id),
      url: info(id)?.url,
      thumbnail: thumbOf(base, id),
      landing: info(id)?.descriptionurl,
    });
    assert.deepEqual(found, [
      {
        ...common(25000905),
        title: "St Paul-Mississippi",
        licence: "by-sa",
        licenceVersion: "3.0",
        licenceUrl: "https://creativecommons.org/licenses/by-sa/3.0/de/deed.en",
        creator: "WikiDeaPi",
        attribution: '"St Paul-Mississippi" by WikiDeaPi (CC BY-SA 3.0 de), via Wikimedia Commons',
      },
      {
        ...common(12066819),
        title: "Wheelhouse at Hudsons Barn, Burn Bridge 016c",
        licence: "by",
        licenceVersion: "3.0",
        licenceUrl: "https://creativecommons.org/licenses/by/3.0",
        creator: "Linda Spashett, Storye book",
        attribution:
          '"Wheelhouse at Hudsons Barn, Burn Bridge 016c" by Linda Spashett, Storye book (CC BY 3.0), via Wikimedia Commons',
      },
      {
        ...common(874043),
        title: "Kitzingen von oben",
        licence: "pdm",
        creator: "Reinhard Brunsch",
        attribution:
          '"Kitzingen von oben" by Reinhard Brunsch (Public domain), via Wikimedia Commons',
      },
      {
        ...common(42106264),
        title: LONG_TITLE,
        licence: "unknown",
        licenceUrl: "https://www.flickr.com/commons/usage/",
        creator: "Internet Archive Book Images",
        attribution: `"${LONG_TITLE}" by Internet Archive Book Images (No restrictions), via Wikimedia Commons`,
      },
    ]);
    assert.equal(found[0]?.url, info(25000905)?.url);
    const query = new URL(server.requests[0]?.path ?? "", "http://local").searchParams;
    assert.equal(query.get("generator"), "search");
    assert.equal(query.get("gsrnamespace"), "6");
    assert.equal(query.get("gsrsearch"), "stone bridge fog filetype:bitmap");
  } finally {
    await server.close();
  }
});

test("every request sends the descriptive User-Agent", async () => {
  const server = await start();
  try {
    const provider = providerFor(server.base);
    const found = await provider.search({ words: "stone bridge fog", limit: 10 }, ctx);
    await provider.thumbnail(found[0] as (typeof found)[number], ctx);
    assert.equal(server.requests.length, 2);
    for (const r of server.requests) {
      assert.equal(r.headers["user-agent"], PUBLIC_USER_AGENT);
      assert.equal(r.headers["api-user-agent"], PUBLIC_USER_AGENT);
      assert.match(
        String(r.headers["user-agent"]),
        /GroveIndex\/.+ \(https:\/\/github\.com\/clockgrove\/groveindex/,
      );
    }
  } finally {
    await server.close();
  }
});

test("requests run in series, and the helper does see overlap", async () => {
  const server = await start();
  const control = await start();
  try {
    const provider = providerFor(server.base);
    const found = await provider.search({ words: "stone bridge fog", limit: 10 }, ctx);
    const bytes = await Promise.all(found.map((c) => provider.thumbnail(c, ctx)));
    assert.deepEqual(
      bytes.map((b) => new TextDecoder().decode(b)),
      IDS.map((id) => `caption ${id}`),
    );
    assert.equal(server.maxInFlight("/"), 1);

    const path = thumbPath(25000905);
    await Promise.all([fetch(`${control.base}${path}`), fetch(`${control.base}${path}`)]);
    assert.equal(control.maxInFlight(path), 2);
  } finally {
    await server.close();
    await control.close();
  }
});

test("licences filter keeps only the listed licences", async () => {
  const server = await start();
  try {
    const found = await providerFor(server.base).search(
      { words: "x", limit: 10, licences: ["pdm"] },
      ctx,
    );
    assert.deepEqual(
      found.map((c) => c.id),
      ["874043"],
    );
  } finally {
    await server.close();
  }
});

test("rules declare query cache and hotlinking", () => {
  const provider = commonsProvider({ env: {} });
  assert.equal(provider.rules.cache, "query");
  assert.equal(provider.rules.hotlink, true);
  assert.equal(provider.id, "commons");
  assert.equal(provider.paid, false);
});

test("a failed thumbnail rejects as remote_failed and the chain continues", async () => {
  const server = await start();
  try {
    const provider = providerFor(server.base);
    const found = await provider.search({ words: "x", limit: 10 }, ctx);
    const first = found[0] as (typeof found)[number];
    const bad = { ...first, thumbnail: `${server.base}/thumb/missing.jpg` };
    const [failed, ok] = await Promise.allSettled([
      provider.thumbnail(bad, ctx),
      provider.thumbnail(first, ctx),
    ]);
    assert.equal(failed.status, "rejected");
    assert.ok(failed.reason instanceof GroveIndexError);
    assert.equal(failed.reason.code, "remote_failed");
    assert.equal(ok.status, "fulfilled");
    assert.equal(new TextDecoder().decode(ok.value), "caption 25000905");
  } finally {
    await server.close();
  }
});

test("ImageDescription becomes plain-text description, omitted when absent", async () => {
  const pages = structuredClone(PAGES) as unknown as {
    imageinfo: { extmetadata: Record<string, { value: string }> }[];
  }[];
  (pages[0] as (typeof pages)[0]).imageinfo[0]!.extmetadata.ImageDescription = {
    value: "<p>A <b>stone</b> bridge</p>",
  };
  const server = await startPublicServer([
    { path: "/w/api.php", body: JSON.stringify({ query: { pages } }) },
  ]);
  try {
    const found = await providerFor(server.base).search({ words: "x", limit: 10 }, ctx);
    const described = found.filter((c) => c.description !== undefined);
    assert.equal(described.length, 1);
    assert.equal(described[0]?.description, "A stone bridge");
  } finally {
    await server.close();
  }
});

test("numeric and named character references in metadata are decoded", async () => {
  const server = await startPublicServer([
    { path: "/w/api.php", body: fixture("commons/entities.json") },
  ]);
  try {
    const found = await providerFor(server.base).search({ words: "x", limit: 10 }, ctx);
    assert.equal(found[0]?.id, "32927749");
    assert.equal(found[0]?.title, "The Red Lantern");
    assert.equal(found[0]?.creator, "McCarthy & Fisher Inc., New York. OCLC # 815323783");
    assert.equal(
      found[0]?.attribution,
      '"The Red Lantern" by McCarthy & Fisher Inc., New York. OCLC # 815323783 (Public domain), via Wikimedia Commons',
    );
    assert.equal(found[1]?.id, "112194661");
    assert.equal(found[1]?.title, "Jiufen at night lantern glow");
    assert.equal(found[1]?.creator, "Sunkenbean");
    assert.equal(
      found[1]?.attribution,
      '"Jiufen at night lantern glow" by Sunkenbean (CC BY-SA 4.0), via Wikimedia Commons',
    );
  } finally {
    await server.close();
  }
});

test("plain text never keeps a tag, however the markup nests", () => {
  assert.equal(plain("<scr<script>ipt>alert(1)</script>"), "alert(1)");
  assert.equal(plain("a<b<c>d>e"), "ae");
  assert.equal(plain("&lt;script&gt; &#60;b&#62;"), "<script> <b>");
});

test("plain drops hidden Wikidata blocks and keeps words apart across breaks", () => {
  // the shape of a Wikidata-built artwork ObjectName on Commons
  const objectName =
    '<span lang="it">Italian: La Gioconda</span> Mona Lisa<div style="display: none;">title QS:P1476,it:"La Gioconda "<div>label QS:Lit,"La Gioconda "</div>label QS:Len,"Mona Lisa"</div>';
  assert.equal(plain(objectName), "Italian: La Gioconda Mona Lisa");
  assert.equal(plain("<DIV STYLE='DISPLAY:NONE'>x</DIV>shown"), "shown");
  assert.equal(
    plain("Original: Ann<br>Derivative work: Bob"),
    "Original: Ann Derivative work: Bob",
  );
  assert.equal(plain("Ann<br/>Bob<br />Cy"), "Ann Bob Cy");
  assert.equal(plain("<p>one</p><p>two</p><ul><li>a</li><li>b</li></ul>"), "one two a b");
  assert.equal(plain('<a href="x">Ann</a><span>Lee</span>'), "AnnLee");
});

// Live Commons Artist values never carried numeric references in sampling, so they are proved here.
test("plain decodes decimal, hexadecimal and named references once", () => {
  assert.equal(plain("Rue du Bac &#8211; l&#x27;aube"), "Rue du Bac \u2013 l'aube");
  assert.equal(plain("a&#160;b"), "a b");
  assert.equal(plain("Jean &amp; Ana &amp;lt;studio&amp;gt;"), "Jean & Ana &lt;studio&gt;");
  assert.equal(plain("&#X41;&#x1F600;"), "A\u{1F600}");
});

test("an error MediaWiki reports with HTTP 200 rejects as remote_failed, never as no matches", async () => {
  const server = await startPublicServer([
    { path: "/w/api.php", body: fixture("commons/error-busy.json") },
  ]);
  try {
    await assert.rejects(
      providerFor(server.base).search({ words: "x", limit: 10 }, ctx),
      (e: unknown) =>
        e instanceof GroveIndexError &&
        e.code === "remote_failed" &&
        e.message.includes("Search is currently too busy. Please try again later.") &&
        e.details.code === "cirrussearch-too-busy-error",
    );
  } finally {
    await server.close();
  }
});
