import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { listWeb, parseUrlList, readSitemap, readUrlFile } from "../../src/web/list.ts";
import { cleanup, cleanupLast, tempDir } from "../helpers/fixture.ts";
import { serveWeb } from "../helpers/web.ts";

const distinct = [
  "/%%41B",
  "/%AB",
  "/a%2Fb",
  "/a/b",
  "/a%2520b",
  "/a%20b",
  "/a+b",
  "/?q=a%26b",
  "/?q=a&b",
  "/#one",
  "/#two",
];
const listed = (paths: string[]) => paths.map((path) => ({ url: `https://example.com${path}` }));

test("URL pairs compare only hex case and escaped unreserved characters", () => {
  const paths = [
    "/~me",
    "/%7Eme",
    "/%c3%a9",
    "/%C3%A9",
    "/é",
    "/%41%7a%30%2D%2E%5F",
    "/Az0-._",
    ...distinct,
    "/a%2fb",
  ];
  assert.deepEqual(
    parseUrlList(
      listed(paths)
        .map((item) => item.url)
        .join("\n"),
    ),
    listed(["/~me", "/%c3%a9", "/%41%7a%30%2D%2E%5F", ...distinct]),
  );
});

test("distinct URLs survive combining explicit URLs with a URL file", async (t) => {
  const dir = await tempDir("distinct");
  t.after(() => cleanup(dir));
  const urlFile = join(dir, "urls");
  const urls = listed(distinct).map((item) => item.url);
  await writeFile(urlFile, urls.slice(1).join("\n"));
  assert.deepEqual(await listWeb({ urls: urls.slice(0, 1), urlFile }), listed(distinct));
});

test("a lone percent stays literal", () => {
  assert.deepEqual(parseUrlList("https://example.com/100%"), listed(["/100%"]));
});

test("URL files and sitemaps keep the first listed spelling and metadata", async (t) => {
  const dir = await tempDir("spellings");
  cleanupLast(t, dir);
  const paths = ["/%7Eme", "/~me", "/%c3%a9", "/%C3%A9", "/é"];
  const web = await serveWeb(
    Object.fromEntries(paths.map((path, i) => [path, { html: "", lastmod: `2026-01-0${i + 1}` }])),
  );
  t.after(() => web.close());
  web.sitemap.on = true;
  const file = join(dir, "urls");
  await writeFile(file, paths.map(web.url).join("\n"));
  const first = web.url("/%7Eme");
  const second = web.url("/%c3%a9");
  assert.deepEqual(await readUrlFile(file), [{ url: first }, { url: second }]);
  assert.deepEqual(await readSitemap(web.url("/sitemap.xml")), [
    { url: first, lastmod: "2026-01-01" },
    { url: second, lastmod: "2026-01-03" },
  ]);
});
