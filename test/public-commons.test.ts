import assert from "node:assert/strict";
import { test } from "node:test";
import { GroveIndexError } from "../src/errors.ts";
import { commonsProvider, plain } from "../src/public/commons.ts";
import { PUBLIC_USER_AGENT, type PublicContext } from "../src/public/provider.ts";
import { fixture, startPublicServer } from "./helpers/public-server.ts";

const ctx: PublicContext = { fetch: (_p, url, init) => fetch(url, init) };
const THUMBS = ["lantern", "flats", "harbour", "doorway"];

const start = () =>
  startPublicServer([
    { path: "/w/api.php", body: fixture("commons/search.json") },
    ...THUMBS.map((n) => ({
      path: `/thumb/${n}.jpg`,
      contentType: "text/plain",
      body: `caption ${n}`,
      delayMs: 30,
    })),
  ]);
const providerFor = (base: string) =>
  commonsProvider({ env: { GIDX_COMMONS_URL: `${base}/w/api.php` } });

test("search returns candidates in index order with licence and attribution", async () => {
  const server = await start();
  try {
    const found = await providerFor(server.base).search({ words: "lantern", limit: 10 }, ctx);
    assert.deepEqual(found, [
      {
        id: "101",
        title: "Red lantern at dusk",
        url: "https://upload.wikimedia.org/wikipedia/commons/1/11/Red_lantern.jpg",
        thumbnail: `${server.base}/thumb/lantern.jpg`,
        landing: "https://commons.wikimedia.org/wiki/File:Red_lantern.jpg",
        licence: "by-sa",
        licenceVersion: "4.0",
        licenceUrl: "https://creativecommons.org/licenses/by-sa/4.0",
        creator: "Mara & Co",
        attribution: '"Red lantern at dusk" by Mara & Co (CC BY-SA 4.0), via Wikimedia Commons',
      },
      {
        id: "202",
        title: "Salt flats",
        url: "https://upload.wikimedia.org/wikipedia/commons/2/22/Salt_flats.jpg",
        thumbnail: `${server.base}/thumb/flats.jpg`,
        landing: "https://commons.wikimedia.org/wiki/File:Salt_flats.jpg",
        licence: "cc0",
        licenceUrl: "https://creativecommons.org/publicdomain/zero/1.0/",
        creator: "Ines Vale",
        attribution: '"Salt flats" by Ines Vale (CC0), via Wikimedia Commons',
      },
      {
        id: "303",
        title: "Quiet harbour",
        url: "https://upload.wikimedia.org/wikipedia/commons/3/33/Quiet_harbour.jpg",
        thumbnail: `${server.base}/thumb/harbour.jpg`,
        landing: "https://commons.wikimedia.org/wiki/File:Quiet_harbour.jpg",
        licence: "pdm",
        creator: "Unknown author",
        attribution: '"Quiet harbour" by Unknown author (Public domain), via Wikimedia Commons',
      },
      {
        id: "404",
        title: "Mystery doorway",
        url: "https://upload.wikimedia.org/wikipedia/commons/4/44/Mystery_doorway.jpg",
        thumbnail: `${server.base}/thumb/doorway.jpg`,
        landing: "https://commons.wikimedia.org/wiki/File:Mystery_doorway.jpg",
        licence: "unknown",
        attribution: '"Mystery doorway", via Wikimedia Commons',
      },
    ]);
    const query = new URL(server.requests[0]?.path ?? "", "http://local").searchParams;
    assert.equal(query.get("generator"), "search");
    assert.equal(query.get("gsrnamespace"), "6");
    assert.equal(query.get("gsrsearch"), "lantern filetype:bitmap");
  } finally {
    await server.close();
  }
});

test("every request sends the descriptive User-Agent", async () => {
  const server = await start();
  try {
    const provider = providerFor(server.base);
    const found = await provider.search({ words: "lantern", limit: 10 }, ctx);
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
    const found = await provider.search({ words: "lantern", limit: 10 }, ctx);
    const bytes = await Promise.all(found.map((c) => provider.thumbnail(c, ctx)));
    assert.deepEqual(
      bytes.map((b) => new TextDecoder().decode(b)),
      ["caption lantern", "caption flats", "caption harbour", "caption doorway"],
    );
    assert.equal(server.maxInFlight("/"), 1);

    await Promise.all([
      fetch(`${control.base}/thumb/lantern.jpg`),
      fetch(`${control.base}/thumb/lantern.jpg`),
    ]);
    assert.equal(control.maxInFlight("/thumb/lantern.jpg"), 2);
  } finally {
    await server.close();
    await control.close();
  }
});

test("licences filter keeps only the listed licences", async () => {
  const server = await start();
  try {
    const found = await providerFor(server.base).search(
      { words: "x", limit: 10, licences: ["cc0"] },
      ctx,
    );
    assert.deepEqual(
      found.map((c) => c.id),
      ["202"],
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
    assert.equal(new TextDecoder().decode(ok.value), "caption lantern");
  } finally {
    await server.close();
  }
});

test("numeric and named character references in metadata are decoded", async () => {
  const server = await startPublicServer([
    { path: "/w/api.php", body: fixture("commons/entities.json") },
  ]);
  try {
    const [found] = await providerFor(server.base).search({ words: "x", limit: 10 }, ctx);
    assert.equal(found?.title, "Rue du Bac \u2013 l'aube");
    assert.equal(found?.creator, "Jean Dupont & Ana Lima &lt;studio&gt;");
    assert.equal(
      found?.attribution,
      '"Rue du Bac \u2013 l\'aube" by Jean Dupont & Ana Lima &lt;studio&gt; (CC BY-SA 4.0), via Wikimedia Commons',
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

test("an error MediaWiki reports with HTTP 200 rejects as remote_failed, never as no matches", async () => {
  const server = await startPublicServer([
    { path: "/w/api.php", body: fixture("commons/error-maxlag.json") },
  ]);
  try {
    await assert.rejects(
      providerFor(server.base).search({ words: "x", limit: 10 }, ctx),
      (e: unknown) =>
        e instanceof GroveIndexError &&
        e.code === "remote_failed" &&
        e.message.includes("7 seconds lagged") &&
        e.details.code === "maxlag",
    );
  } finally {
    await server.close();
  }
});
