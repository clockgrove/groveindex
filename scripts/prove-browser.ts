import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { webPageDir, webSource } from "../src/web/source.ts";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test, type TestContext } from "node:test";
import { serverScope } from "../src/sandbox.ts";
import { playwrightCapture } from "../src/web/playwright.ts";
import { DEFAULT_VIEWPORT } from "../src/web/capture.ts";

test("server renders the main response with Chromium but cannot load a subresource", async (t) => {
  const requests: string[] = [];
  const server = createServer((req, res) => {
    requests.push(req.url!);
    res.setHeader("Content-Type", "text/html");
    res.end(
      req.url === "/"
        ? '<title>pending</title><script src="/second.js" onerror="document.title=\'blocked\'"></script><article><p>First paragraph of the isolated browser rendering trial.</p></article>'
        : 'document.title="loaded"',
    );
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  t.after(() => {
    server.close();
  });
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  const url = "http://127.0.0.1:" + addr.port + "/";
  const stateDir = await mkdtemp(join(tmpdir(), "web-proof-"));
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  const source = webSource({
    stateDir,
    urls: [url],
    robots: false,
    capture: () => playwrightCapture(),
  });
  const docs = await serverScope(() => source.list());
  assert.equal(docs.length, 1);
  assert.equal(docs[0]?.fields?.title, "blocked");
  assert.equal(docs[0]?.fields?.finalUrl, url);
  assert.equal(docs[0]?.text, "First paragraph of the isolated browser rendering trial.");
  assert.deepEqual(requests, ["/"]);
  const dir = webPageDir(stateDir, url);
  for (const image of ["viewport.png", "tile1.png"]) {
    assert.equal(
      (await readFile(join(dir, image))).subarray(0, 8).toString("hex"),
      "89504e470d0a1a0a",
    );
  }
});

test("server capture refuses remote browsers and channels with a typed error", async () => {
  for (const options of [
    { connect: "ws://127.0.0.1/" },
    { connectOverCDP: "http://127.0.0.1/" },
    { channel: "chrome" },
  ]) {
    await assert.rejects(
      serverScope(() =>
        playwrightCapture(options).capture("http://127.0.0.1/", { viewport: DEFAULT_VIEWPORT }),
      ),
      {
        code: "decode_failed",
        message: "Server capture requires the local Chromium headless shell.",
      },
    );
  }
});

async function serveDocument(t: TestContext, body: Buffer, contentType: string) {
  const server = createServer((_, res) => {
    res.setHeader("Content-Type", contentType);
    res.end(body);
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  t.after(() => {
    server.close();
  });
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  const url = "http://127.0.0.1:" + addr.port + "/";
  const stateDir = await mkdtemp(join(tmpdir(), "web-proof-"));
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  return { url, stateDir };
}

test("server capture preserves hash routes in navigation and provenance", async (t) => {
  const { url, stateDir } = await serveDocument(
    t,
    Buffer.from(
      "<script>document.title=location.hash</script><article><p>Content on this route.</p></article>",
    ),
    "text/html",
  );
  const routes = ["#/books", "#/music"];
  const source = webSource({
    stateDir,
    urls: routes.map((route) => url + route),
    robots: false,
    capture: () => playwrightCapture(),
  });
  const docs = await serverScope(() => source.list());
  assert.deepEqual(
    docs.map((d) => [d.fields?.title, d.fields?.finalUrl, d.provenance?.sourceUri]),
    routes.map((route) => [route, url + route, url + route]),
  );
  const page = await serverScope(() =>
    playwrightCapture().capture(url + "#/books", { viewport: DEFAULT_VIEWPORT }),
  );
  assert.equal(page.title, "#/books");
  assert.equal(page.finalUrl, url + "#/books");
});

test("server capture decodes Windows-1252 response bytes in Chromium", async (t) => {
  const text = "Café serves fresh pastries every morning.";
  const { url, stateDir } = await serveDocument(
    t,
    Buffer.from(`<title>Café</title><article><p>${text}</p></article>`, "latin1"),
    "text/html; charset=windows-1252",
  );
  const source = webSource({
    stateDir,
    urls: [url],
    robots: false,
    capture: () => playwrightCapture(),
  });
  const docs = await serverScope(() => source.list());
  assert.equal(docs[0]?.fields?.title, "Café");
  assert.equal(docs[0]?.text, text);
  const page = await serverScope(() =>
    playwrightCapture().capture(url, { viewport: DEFAULT_VIEWPORT }),
  );
  assert.equal(page.title, "Café");
});
