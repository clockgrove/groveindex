import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { GroveIndexError } from "../../src/errors.ts";
import { listWeb, parseUrlList, readSitemap, readUrlFile } from "../../src/web/list.ts";
import { parseRobots, robotsGate, WEB_USER_AGENT } from "../../src/web/robots.ts";

interface Seen {
  path: string;
  userAgent: string | undefined;
}

async function serve(
  routes: Record<string, { status?: number; body?: string }>,
): Promise<{ base: string; seen: Seen[]; close: () => Promise<void> }> {
  const seen: Seen[] = [];
  const server: Server = createServer((req: IncomingMessage, res) => {
    seen.push({ path: req.url ?? "", userAgent: req.headers["user-agent"] });
    const route = routes[req.url ?? ""];
    res.statusCode = route ? (route.status ?? 200) : 404;
    res.end(route?.body ?? "");
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as AddressInfo;
  return {
    base: `http://127.0.0.1:${port}`,
    seen,
    close: () => new Promise((r) => server.close(() => r())),
  };
}

const at = (path: string) => `http://example.test${path}`;

test("parseRobots: the token group beats *", () => {
  const rules = parseRobots(
    "User-agent: *\nDisallow: /\n\nUser-agent: groveindex\nDisallow: /private\n",
  );
  assert.equal(rules.allows(at("/public")), true);
  assert.equal(rules.allows(at("/private/a")), false);
});

test("parseRobots: * group applies when no token group, and no group allows all", () => {
  assert.equal(parseRobots("User-agent: *\nDisallow: /x").allows(at("/x/1")), false);
  assert.equal(parseRobots("User-agent: other\nDisallow: /").allows(at("/x")), true);
  assert.equal(parseRobots("").allows(at("/x")), true);
});

test("parseRobots: consecutive and repeated groups merge", () => {
  const rules = parseRobots(
    "User-agent: a\nUser-agent: GroveIndex\nDisallow: /one # note\n\nUser-agent: GROVEINDEX\nDisallow: /two\nSitemap: http://x/s.xml\nCrawl-delay: 5\n",
  );
  assert.equal(rules.allows(at("/one")), false);
  assert.equal(rules.allows(at("/two")), false);
  assert.equal(rules.allows(at("/three")), true);
});

test("parseRobots: longest match wins and Allow wins ties", () => {
  const rules = parseRobots(
    "User-agent: *\nDisallow: /docs\nAllow: /docs/open\nDisallow: /tie\nAllow: /tie\n",
  );
  assert.equal(rules.allows(at("/docs/closed")), false);
  assert.equal(rules.allows(at("/docs/open/page")), true);
  assert.equal(rules.allows(at("/tie")), true);
});

test("parseRobots: * and $, query, empty Disallow and robots.txt", () => {
  const rules = parseRobots(
    "User-agent: *\nDisallow: /*.pdf$\nDisallow: /search?\nDisallow:\nDisallow: /\nAllow: /ok$\n",
  );
  assert.equal(rules.allows(at("/a/b.pdf")), false);
  assert.equal(rules.allows(at("/a/b.pdf?x=1")), false);
  assert.equal(rules.allows(at("/ok")), true);
  assert.equal(rules.allows(at("/ok/more")), false);
  assert.equal(rules.allows(at("/robots.txt")), true);
  assert.equal(parseRobots("User-agent: *\nDisallow:\n").allows(at("/anything")), true);
  assert.equal(parseRobots("User-agent: *\nDisallow: /search?\n").allows(at("/search?q=1")), false);
});

test("robotsGate: rules, User-Agent, once per origin", async () => {
  const server = await serve({ "/robots.txt": { body: "User-agent: *\nDisallow: /secret\n" } });
  try {
    const gate = robotsGate();
    const results = await Promise.all([
      gate(`${server.base}/secret/a`),
      gate(`${server.base}/open`),
      gate(`${server.base}/secret/b`),
    ]);
    assert.deepEqual(results, ["disallowed", "allowed", "disallowed"]);
    assert.equal(await gate(`${server.base}/more`), "allowed");
    assert.equal(server.seen.length, 1);
    assert.equal(server.seen[0]?.path, "/robots.txt");
    assert.equal(server.seen[0]?.userAgent, WEB_USER_AGENT);
  } finally {
    await server.close();
  }
});

test("robotsGate: 404 allows all, 500 and a network failure are unavailable", async () => {
  const missing = await serve({});
  const broken = await serve({ "/robots.txt": { status: 500 } });
  try {
    assert.equal(await robotsGate()(`${missing.base}/x`), "allowed");
    assert.equal(await robotsGate()(`${broken.base}/x`), "unavailable");
  } finally {
    await missing.close();
    await broken.close();
  }
  assert.equal(await robotsGate()(`${missing.base}/x`), "unavailable");
});

test("parseUrlList: comments, blanks, fragments and duplicates", () => {
  const listed = parseUrlList(
    "# pages\n\nhttp://example.test/a#top\r\n  https://example.test/b  \nhttp://example.test/a\n",
  );
  assert.deepEqual(listed, [
    { url: "http://example.test/a#top" },
    { url: "https://example.test/b" },
    { url: "http://example.test/a" },
  ]);
});

test("parseUrlList: hash-routed pages stay two pages, fragment kept", () => {
  assert.deepEqual(parseUrlList("https://app.example/#/docs/a\nhttps://app.example/#/docs/b\n"), [
    { url: "https://app.example/#/docs/a" },
    { url: "https://app.example/#/docs/b" },
  ]);
});

test("parseUrlList: a bad line is refused with its number", () => {
  for (const text of ["http://example.test/a\nnot a url\n", "ftp://example.test/a"]) {
    assert.throws(
      () => parseUrlList(text),
      (error: unknown) =>
        error instanceof GroveIndexError &&
        error.code === "invalid_input" &&
        /Line [12]\b/.test(error.message),
    );
  }
  assert.throws(() => parseUrlList("\n\nbad"), /Line 3/);
});

test("readUrlFile: reads a file and refuses an unreadable one naming the path", async () => {
  const dir = await mkdtemp(join(process.env.TMPDIR ?? tmpdir(), "web-list-"));
  try {
    const path = join(dir, "urls.txt");
    await writeFile(path, "http://example.test/a\n");
    assert.deepEqual(await readUrlFile(path), [{ url: "http://example.test/a" }]);
    const missing = join(dir, "none.txt");
    await assert.rejects(
      readUrlFile(missing),
      (error: unknown) =>
        error instanceof GroveIndexError &&
        error.code === "invalid_input" &&
        error.message.includes(missing),
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("readSitemap: a urlset with lastmod, entities and CDATA; no page is requested", async () => {
  const server = await serve({
    "/sitemap.xml": {
      body: `<?xml version="1.0"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
<url><loc>http://example.test/a?x=1&amp;y=2</loc><lastmod>2026-01-02</lastmod></url>
<url><loc><![CDATA[http://example.test/b?p=1&q=2]]></loc></url>
<url><loc> http://example.test/c&#38;d#frag </loc><lastmod>2026-02-03T00:00:00Z</lastmod></url>
</urlset>`,
    },
  });
  try {
    const listed = await readSitemap(`${server.base}/sitemap.xml`);
    assert.deepEqual(listed, [
      { url: "http://example.test/a?x=1&y=2", lastmod: "2026-01-02" },
      { url: "http://example.test/b?p=1&q=2" },
      { url: "http://example.test/c&d#frag", lastmod: "2026-02-03T00:00:00Z" },
    ]);
    assert.deepEqual(
      server.seen.map((s) => s.path),
      ["/sitemap.xml"],
    );
    assert.equal(server.seen[0]?.userAgent, WEB_USER_AGENT);
  } finally {
    await server.close();
  }
});

test("readSitemap: a sitemapindex is read one level deep", async () => {
  const server = await serve({
    "/index.xml": {
      body: `<sitemapindex><sitemap><loc>__B__/one.xml</loc></sitemap><sitemap><loc>__B__/nested.xml</loc></sitemap></sitemapindex>`,
    },
    "/one.xml": { body: `<urlset><url><loc>http://example.test/1</loc></url></urlset>` },
    "/nested.xml": {
      body: `<sitemapindex><sitemap><loc>__B__/deep.xml</loc></sitemap></sitemapindex>`,
    },
    "/deep.xml": { body: `<urlset><url><loc>http://example.test/deep</loc></url></urlset>` },
  });
  try {
    const fetchRewriting: typeof fetch = async (input, init) => {
      const response = await fetch(input, init);
      const text = (await response.text()).replaceAll("__B__", server.base);
      return new Response(text, { status: response.status });
    };
    const listed = await readSitemap(`${server.base}/index.xml`, { fetch: fetchRewriting });
    assert.deepEqual(listed, [{ url: "http://example.test/1" }]);
    assert.deepEqual(
      server.seen.map((s) => s.path),
      ["/index.xml", "/one.xml", "/nested.xml"],
    );
  } finally {
    await server.close();
  }
});

test("readSitemap: comments are skipped and a namespace prefix is read", async () => {
  const server = await serve({
    "/sitemap.xml": {
      body: `<?xml version="1.0"?><sm:urlset xmlns:sm="http://www.sitemaps.org/schemas/sitemap/0.9">
<!-- <sm:url><sm:loc>http://example.test/retired</sm:loc></sm:url> -->
<sm:url><sm:loc>http://example.test/live</sm:loc><sm:lastmod>2026-04-05</sm:lastmod></sm:url>
</sm:urlset>`,
    },
    "/plain.xml": {
      body: `<urlset><!-- <url><loc>http://example.test/retired</loc></url> --><url><loc>http://example.test/x</loc></url></urlset>`,
    },
  });
  try {
    assert.deepEqual(await readSitemap(`${server.base}/sitemap.xml`), [
      { url: "http://example.test/live", lastmod: "2026-04-05" },
    ]);
    assert.deepEqual(await readSitemap(`${server.base}/plain.xml`), [
      { url: "http://example.test/x" },
    ]);
  } finally {
    await server.close();
  }
});

test("readSitemap: an extension's nested loc names no page", async () => {
  const server = await serve({
    "/sitemap.xml": {
      body: `<?xml version="1.0"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:image="http://www.google.com/schemas/sitemap-image/1.1" xmlns:video="http://www.google.com/schemas/sitemap-video/1.1">
<url><loc>http://example.test/post</loc><image:image><image:loc>http://example.test/uploads/photo.jpg</image:loc></image:image><lastmod>2026-05-06</lastmod></url>
<url><video:video><video:loc>http://example.test/clip.mp4</video:loc><video:lastmod>2020-01-01</video:lastmod></video:video><br/><loc>http://example.test/watch</loc></url>
</urlset>`,
    },
  });
  try {
    assert.deepEqual(await readSitemap(`${server.base}/sitemap.xml`), [
      { url: "http://example.test/post", lastmod: "2026-05-06" },
      { url: "http://example.test/watch" },
    ]);
  } finally {
    await server.close();
  }
});

test("readSitemap: a document that is no sitemap is refused, never an empty list", async () => {
  const server = await serve({ "/sitemap.xml": { body: "<html><body>Not found</body></html>" } });
  try {
    await assert.rejects(
      readSitemap(`${server.base}/sitemap.xml`),
      (error: unknown) =>
        error instanceof GroveIndexError &&
        error.code === "invalid_input" &&
        error.details.root === "html",
    );
  } finally {
    await server.close();
  }
});

test("readSitemap: a missing sitemap is refused with its status", async () => {
  const server = await serve({});
  try {
    await assert.rejects(
      readSitemap(`${server.base}/sitemap.xml`),
      (error: unknown) =>
        error instanceof GroveIndexError &&
        error.code === "invalid_input" &&
        error.details.status === 404 &&
        error.details.sitemap === `${server.base}/sitemap.xml`,
    );
  } finally {
    await server.close();
  }
});

test("listWeb: urls, URL file then sitemap, each once; none given is refused", async () => {
  const dir = await mkdtemp(join(process.env.TMPDIR ?? tmpdir(), "web-list-"));
  const server = await serve({
    "/s.xml": {
      body: `<urlset><url><loc>http://example.test/c</loc><lastmod>2026-03-04</lastmod></url><url><loc>http://example.test/a</loc></url></urlset>`,
    },
  });
  try {
    const path = join(dir, "urls.txt");
    await writeFile(
      path,
      "http://example.test/b\nhttp://example.test/a#x\nhttp://example.test/a\n",
    );
    const listed = await listWeb({
      urls: ["http://example.test/a"],
      urlFile: path,
      sitemap: `${server.base}/s.xml`,
    });
    assert.deepEqual(listed, [
      { url: "http://example.test/a" },
      { url: "http://example.test/b" },
      { url: "http://example.test/a#x" },
      { url: "http://example.test/c", lastmod: "2026-03-04" },
    ]);
    await assert.rejects(
      listWeb({}),
      (error: unknown) => error instanceof GroveIndexError && error.code === "invalid_input",
    );
  } finally {
    await server.close();
    await rm(dir, { recursive: true, force: true });
  }
});
