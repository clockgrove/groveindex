import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { after, before, describe, it } from "node:test";
import { PNG } from "pngjs";
import { serverScope } from "../../src/sandbox.ts";
import { GroveIndexError } from "../../src/errors.ts";
import { DEFAULT_VIEWPORT, pageTiles } from "../../src/web/capture.ts";
import { type ChromiumLike, playwrightCapture } from "../../src/web/playwright.ts";
import { ScriptedCapture } from "../../src/web/scripted-capture.ts";
import { browserChoiceFile, readBrowserChoice, setupWeb } from "../../src/web/setup.ts";
import { cleanup, tempDir } from "../helpers/fixture.ts";

function png(width: number, height: number, rowValue = (y: number) => y): Uint8Array {
  const image = new PNG({ width, height });
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      image.data.set([rowValue(y), 0, 0, 255], (y * width + x) * 4);
    }
  }
  return new Uint8Array(PNG.sync.write(image));
}

describe("pageTiles", () => {
  it("cuts a page into tiles of the given height, keeping pixel rows", () => {
    const tiles = pageTiles(png(10, 25), 10);
    assert.deepEqual(
      tiles.map((t) => PNG.sync.read(Buffer.from(t)).height),
      [10, 10, 5],
    );
    const last = PNG.sync.read(Buffer.from(tiles[2] as Uint8Array));
    assert.equal(last.data[0], 20);
    assert.equal(last.data[4 * 10 * 4], 24);
  });

  it("honours the maximum", () => {
    assert.equal(pageTiles(png(4, 100), 10, 3).length, 3);
  });

  it("refuses a non-PNG and a bad height", () => {
    assert.throws(
      () => pageTiles(new Uint8Array([1, 2, 3]), 10),
      (e) => e instanceof GroveIndexError && e.code === "invalid_input",
    );
    assert.throws(
      () => pageTiles(png(4, 4), 0),
      (e) => e instanceof GroveIndexError && e.code === "invalid_input",
    );
  });
});

describe("ScriptedCapture", () => {
  let server: Server;
  let base = "";
  before(async () => {
    server = createServer((req, res) => {
      res.setHeader("X-Test", "yes");
      res.setHeader("content-type", "text/html");
      if (req.url === "/missing") {
        res.statusCode = 404;
        res.end("<title>Gone</title>");
        return;
      }
      const sections = req.url === "/long" ? 3 : 0;
      res.end(
        `<html><head><title> Fish &amp; Chips </title></head><body>${"<section>x</section>".repeat(sections)}</body></html>`,
      );
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  after(() => server.close());

  it("reports the response and a deterministic render", async () => {
    const scripted = new ScriptedCapture();
    const a = await scripted.capture(`${base}/`, { viewport: { width: 20, height: 10 } });
    const b = await scripted.capture(`${base}/`, { viewport: { width: 20, height: 10 } });
    assert.equal(scripted.id, "scripted");
    assert.equal(a.title, "Fish & Chips");
    assert.equal(a.status, 200);
    assert.equal(a.headers["x-test"], "yes");
    assert.equal(a.finalUrl, `${base}/`);
    assert.deepEqual(a.fullPage, b.fullPage);
    assert.deepEqual(a.viewport, b.viewport);
    assert.equal(PNG.sync.read(Buffer.from(a.viewport)).height, 10);
    assert.deepEqual(scripted.captured, [`${base}/`, `${base}/`]);
    assert.equal((await scripted.capture(`${base}/missing`, DEFAULT_OPTIONS)).status, 404);
  });

  it("makes one tile per section and a different page differs", async () => {
    const scripted = new ScriptedCapture();
    const options = { viewport: { width: 8, height: 6 } };
    const long = await scripted.capture(`${base}/long`, options);
    const short = await scripted.capture(`${base}/`, options);
    assert.equal(pageTiles(long.fullPage, 6).length, 3);
    assert.equal(pageTiles(short.fullPage, 6).length, 1);
    assert.notDeepEqual(long.viewport, short.viewport);
  });
});

const DEFAULT_OPTIONS = { viewport: { width: 8, height: 6 } };

function fakeChromium(failWith?: Error) {
  const calls: { method: string; arg: unknown }[] = [];
  const events: string[] = [];
  let contextViewport: unknown;
  const browser = {
    async newContext(o: { viewport: unknown }) {
      contextViewport = o.viewport;
      return {
        async newPage() {
          return {
            async goto(url: string, o: { waitUntil: string; timeout: number }) {
              events.push(`goto ${url} ${o.waitUntil} ${o.timeout}`);
              return { status: () => 201, headers: () => ({ "content-type": "text/html" }) };
            },
            content: async () => "<p>hi</p>",
            title: async () => "Hi",
            screenshot: async (o: { fullPage?: boolean }) => new Uint8Array([o.fullPage ? 2 : 1]),
            url: () => "http://example.test/final",
          };
        },
        async close() {
          events.push("context closed");
        },
      };
    },
    async close() {
      events.push("browser closed");
    },
  };
  const record = (method: string) => async (arg: unknown) => {
    calls.push({ method, arg });
    if (failWith) throw failWith;
    return browser;
  };
  const chromium: ChromiumLike = {
    launch: record("launch") as ChromiumLike["launch"],
    connect: record("connect") as ChromiumLike["connect"],
    connectOverCDP: record("connectOverCDP") as ChromiumLike["connectOverCDP"],
  };
  return { chromium, calls, events, viewport: () => contextViewport };
}

it("server capture reports a missing shell with browser setup guidance", async (t) => {
  const dir = await tempDir("web-missing-");
  t.after(() => cleanup(dir));
  const server = createServer((_, res) => res.end("<title>Test</title>"));
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  t.after(() => {
    server.close();
  });
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
  const capture = playwrightCapture({ executablePath: join(dir, "no-shell") });
  await assert.rejects(
    serverScope(() => capture.capture(url, DEFAULT_OPTIONS)),
    (e) => {
      assert.ok(e instanceof GroveIndexError);
      assert.equal(e.code, "browser_missing");
      assert.deepEqual(e.details, {
        piece: "browser",
        title: "Chromium headless shell for web pages",
        setup: "gidx setup",
        mcpTool: "setup",
      });
      assert.match(e.hint ?? "", /gidx setup/);
      return true;
    },
  );
});

// Fake-only: these drive playwrightCapture through a stand-in chromium; no real browser runs here.
describe("playwrightCapture (fake chromium)", () => {
  it("launches the headless shell by default, once", async () => {
    const f = fakeChromium();
    const capture = playwrightCapture({ chromium: f.chromium, timeoutMs: 5000 });
    assert.equal(capture.id, "playwright");
    const page = await capture.capture("http://example.test/", {
      viewport: { width: 640, height: 480 },
    });
    await capture.capture("http://example.test/", DEFAULT_OPTIONS);
    assert.deepEqual(f.calls, [{ method: "launch", arg: { headless: true } }]);
    assert.deepEqual(page, {
      finalUrl: "http://example.test/final",
      status: 201,
      headers: { "content-type": "text/html" },
      html: "<p>hi</p>",
      title: "Hi",
      viewport: new Uint8Array([1]),
      fullPage: new Uint8Array([2]),
    });
    assert.ok(f.events.includes("goto http://example.test/ load 5000"));
    assert.equal(f.events.filter((e) => e === "context closed").length, 2);
  });

  it("sets the context viewport", async () => {
    const f = fakeChromium();
    const capture = playwrightCapture({ chromium: f.chromium });
    await capture.capture("http://example.test/", { viewport: { width: 640, height: 480 } });
    assert.deepEqual(f.viewport(), { width: 640, height: 480 });
  });

  it("passes a channel, and connects to remote endpoints", async () => {
    const a = fakeChromium();
    await playwrightCapture({ chromium: a.chromium, channel: "chrome" }).capture(
      "http://x.test/",
      DEFAULT_OPTIONS,
    );
    assert.deepEqual(a.calls, [{ method: "launch", arg: { headless: true, channel: "chrome" } }]);
    const b = fakeChromium();
    await playwrightCapture({ chromium: b.chromium, connect: "ws://h:1/x" }).capture(
      "http://x.test/",
      DEFAULT_OPTIONS,
    );
    assert.deepEqual(b.calls, [{ method: "connect", arg: "ws://h:1/x" }]);
    const c = fakeChromium();
    await playwrightCapture({ chromium: c.chromium, connectOverCDP: "http://h:9222" }).capture(
      "http://x.test/",
      DEFAULT_OPTIONS,
    );
    assert.deepEqual(c.calls, [{ method: "connectOverCDP", arg: "http://h:9222" }]);
  });

  it("refuses two choices", () => {
    assert.throws(
      () => playwrightCapture({ channel: "chrome", connect: "ws://h:1" }),
      (e) => e instanceof GroveIndexError && e.code === "invalid_input",
    );
  });

  it("reports a missing browser", async () => {
    const launch = fakeChromium(new Error("no executable"));
    await assert.rejects(
      playwrightCapture({ chromium: launch.chromium }).capture("http://x.test/", DEFAULT_OPTIONS),
      (e) =>
        e instanceof GroveIndexError &&
        e.code === "browser_missing" &&
        e.message.includes("Chromium headless shell") &&
        (e.hint ?? "").includes("gidx setup"),
    );
    const remote = fakeChromium(new Error("refused"));
    await assert.rejects(
      playwrightCapture({ chromium: remote.chromium, connectOverCDP: "http://h:9222" }).capture(
        "http://x.test/",
        DEFAULT_OPTIONS,
      ),
      (e) =>
        e instanceof GroveIndexError &&
        e.code === "browser_missing" &&
        e.message.includes("http://h:9222"),
    );
  });

  it("closes the browser once", async () => {
    const f = fakeChromium();
    const capture = playwrightCapture({ chromium: f.chromium });
    await capture.close?.();
    assert.equal(f.events.length, 0);
    await capture.capture("http://x.test/", DEFAULT_OPTIONS);
    await capture.close?.();
    await capture.close?.();
    assert.equal(f.events.filter((e) => e === "browser closed").length, 1);
  });
});

// Fake-only: the installer is a stand-in, so no browser is downloaded.
describe("setupWeb (fake installer)", () => {
  it("installs the headless shell by default and records {}", async () => {
    const dir = await tempDir("web-setup");
    try {
      const runs: string[][] = [];
      const result = await setupWeb({
        stateDir: dir,
        install: async (args) => void runs.push(args),
      });
      assert.deepEqual(runs, [["install", "chromium-headless-shell"]]);
      assert.deepEqual(result.installed, ["chromium-headless-shell"]);
      assert.equal(result.file, browserChoiceFile(dir));
      assert.deepEqual(JSON.parse(await readFile(result.file, "utf8")), {});
      assert.deepEqual(await readBrowserChoice(dir), {});
    } finally {
      await cleanup(dir);
    }
  });

  it("installs nothing for a channel or a remote browser and records the choice", async () => {
    const dir = await tempDir("web-setup");
    try {
      const install = async () => assert.fail("must not install");
      for (const choice of [
        { channel: "chrome" },
        { connect: "ws://h:1/x" },
        { connectOverCDP: "http://h:9222" },
      ]) {
        const result = await setupWeb({ stateDir: dir, install, ...choice });
        assert.deepEqual(result.installed, []);
        assert.deepEqual(await readBrowserChoice(dir), choice);
      }
    } finally {
      await cleanup(dir);
    }
  });

  it("validates the choice", async () => {
    const bad = [
      { channel: "chrome", connect: "ws://h:1" },
      { channel: "" },
      { connect: "http://h:1" },
      { connectOverCDP: "ftp://h:1" },
    ];
    for (const choice of bad) {
      await assert.rejects(
        setupWeb({ stateDir: "/nonexistent", install: async () => {}, ...choice }),
        (e) => e instanceof GroveIndexError && e.code === "invalid_input",
      );
    }
  });

  it("names an unreadable choice file", async () => {
    const dir = await tempDir("web-setup");
    try {
      await setupWeb({ stateDir: dir, install: async () => {} });
      const { writeFile } = await import("node:fs/promises");
      await writeFile(browserChoiceFile(dir), "{nope");
      await assert.rejects(
        readBrowserChoice(dir),
        (e) =>
          e instanceof GroveIndexError &&
          e.code === "invalid_input" &&
          e.message.includes("browser.json"),
      );
    } finally {
      await cleanup(dir);
    }
  });
});

describe("package", () => {
  it("depends on playwright-core only, so installing downloads no browser", async () => {
    const pkg = JSON.parse(await readFile(new URL("../../package.json", import.meta.url), "utf8"));
    const deps = { ...pkg.dependencies, ...pkg.optionalDependencies, ...pkg.peerDependencies };
    assert.ok(deps["playwright-core"]);
    assert.equal(deps.playwright, undefined);
    assert.equal(deps["@playwright/test"], undefined);
  });
});
