import { bearer, configFile } from "../helpers/access.ts";
import assert from "node:assert/strict";
import { type ChildProcess, execFile, spawn } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { type Capture, playwrightCapture, ScriptedCapture, webSource } from "../../src/index.ts";
import { webPageDir } from "../../src/web/source.ts";
import { cleanup, tempDir } from "../helpers/fixture.ts";
import { serveWeb, type WebFixture } from "../helpers/web.ts";

const ROOT = join(import.meta.dirname, "../..");
const KEY_VAR = "GIDX_WEB_CLI_KEY";
const env = { ...process.env, [KEY_VAR]: bearer };

interface Run {
  code: number;
  stdout: string;
  stderr: string;
}

const gidx = (args: string[]): Promise<Run> =>
  new Promise((resolve) => {
    execFile(
      process.execPath,
      ["src/cli.ts", ...args],
      { cwd: ROOT, env },
      (error, stdout, stderr) => {
        const code = error === null ? 0 : typeof error.code === "number" ? error.code : 1;
        resolve({ code, stdout, stderr });
      },
    );
  });

// biome-ignore lint/suspicious/noExplicitAny: results are asserted on field by field
const json = async (args: string[]): Promise<any> => {
  const r = await gidx([...args, "--json"]);
  assert.equal(r.code, 0, r.stderr);
  return JSON.parse(r.stdout);
};

const article = (title: string, ...sections: string[]) =>
  `<html><head><title>${title}</title></head><body><article><h1>${title}</h1>${sections
    .map((p) => `<section><p>${p} ${"Lorem ipsum dolor sit amet. ".repeat(12)}</p></section>`)
    .join("")}</article></body></html>`;

let web: WebFixture;
const dirs: string[] = [];
before(async () => {
  web = await serveWeb({
    "/tides": {
      html: article("Harbour tides", "Low water at dawn.", "High water at noon.", "Neap tides."),
      etag: '"tides-1"',
    },
    "/orchards": {
      html: article("Apple orchards", "Cider apples ripen late."),
      etag: '"orchards-1"',
    },
  });
});
after(async () => {
  await web.close();
  await cleanup(...dirs);
});

async function scratch() {
  const dir = await tempDir("web-cli");
  const state = await tempDir("web-cli-state");
  dirs.push(dir, state);
  const urls = join(dir, "urls.txt");
  await writeFile(urls, `${web.url("/tides")}\n${web.url("/orchards")}\n`);
  const common = ["--embedder", "scripted", "--state", state, "--index", join(dir, "index")];
  return { dir, state, urls, common };
}

describe("gidx index --url-file and --sitemap", () => {
  test("pages are found by words and by an example image; unchanged pages are not captured again", async () => {
    const s = await scratch();
    const first = await json(["index", "--url-file", s.urls, ...s.common]);
    assert.equal(first.written, 2);
    assert.deepEqual(first.skipped, []);

    const byWords = await json(["find", "low", "water", "dawn", ...s.common]);
    assert.equal(byWords.hits[0]?.id, web.url("/tides"));

    const tile = join(webPageDir(s.state, web.url("/tides")), "tile2.png");
    const byImage = await json(["find", "--like", tile, ...s.common]);
    assert.equal(byImage.hits[0]?.id, web.url("/tides"));
    assert.equal(byImage.hits[0]?.view, "tile2");
    const readable = await gidx(["find", "--like", tile, ...s.common]);
    assert.match(readable.stdout, /image tile2/);

    const before = web.requests.length;
    const second = await json(["index", "--url-file", s.urls, ...s.common]);
    assert.equal(second.written, 0);
    const gets = web.requests.slice(before).filter((r) => r.path === "/tides");
    assert.ok(gets.length > 0);
    assert.ok(gets.every((r) => r.headers["if-none-match"] === '"tides-1"'));

    const readableIndex = await gidx(["index", "--url-file", s.urls, "--rebuild", ...s.common]);
    assert.match(
      readableIndex.stdout,
      /^indexed: \d+ written, \d+ removed, \d+ images and \d+ texts embedded/,
    );
  });

  test("the listed page ID survives reindexing, get and removal checks", async () => {
    const s = await scratch();
    const url = web.url("/tides#%7eme");
    await writeFile(s.urls, url);
    const index = ["index", "--url-file", s.urls, ...s.common];
    assert.equal((await json(index)).written, 1);
    assert.equal((await json(index)).written, 0);

    const { hits } = await json(["find", "low", "water", ...s.common]);
    const id = hits[0].id;
    assert.equal(id, url);
    const doc = await json(["get", id, "--text", ...s.common]);
    assert.equal(doc.id, id);
    assert.match(doc.text.content, /Low water at dawn/);

    const removed = await gidx(["remove", id, "--json", ...s.common]);
    assert.equal(removed.code, 1);
    const { error } = JSON.parse(removed.stderr);
    assert.equal(error.code, "conflict");
    assert.deepEqual(error.details, { id, origin: "web" });
  });

  test("a sitemap lists the pages", async () => {
    const s = await scratch();
    web.sitemap.on = true;
    try {
      const r = await json(["index", "--sitemap", web.url("/sitemap.xml"), ...s.common]);
      assert.equal(r.written, 2);
    } finally {
      web.sitemap.on = false;
    }
  });

  test("robots.txt skips a page until --ignore-robots", async () => {
    const s = await scratch();
    web.robots.text = "User-agent: *\nDisallow: /orchards\n";
    try {
      const r = await gidx(["index", "--url-file", s.urls, ...s.common]);
      assert.equal(r.code, 0, r.stderr);
      assert.match(r.stdout, /skipped: \S+\/orchards \(robots\.txt\)/);
      const all = await json(["index", "--url-file", s.urls, "--ignore-robots", ...s.common]);
      assert.deepEqual(all.skipped, []);
      const found = await json(["find", "cider", "apples", ...s.common]);
      assert.equal(found.hits[0]?.id, web.url("/orchards"));
    } finally {
      delete web.robots.text;
    }
  });

  test("a folder with --url-file is refused", async () => {
    const s = await scratch();
    const r = await gidx(["index", s.dir, "--url-file", s.urls, "--json", ...s.common]);
    assert.equal(r.code, 1);
    assert.equal(JSON.parse(r.stderr).error.code, "invalid_input");
  });
});

describe("gidx setup", () => {
  test("two browser choices are refused before anything is installed", async () => {
    const state = await tempDir("web-cli-setup");
    dirs.push(state);
    const r = await gidx([
      "setup",
      "--channel",
      "chrome",
      "--cdp",
      "http://localhost:9222",
      "--state",
      state,
      "--json",
    ]);
    assert.equal(r.code, 1);
    assert.equal(JSON.parse(r.stderr).error.code, "invalid_input");
  });

  test("a target argument is an unknown argument", async () => {
    const r = await gidx(["setup", "web", "--json"]);
    assert.equal(r.code, 1);
    assert.match(r.stderr, /unknown argument|too many arguments/i);
  });
});

describe("gidx index --url-file against gidx serve", () => {
  let server: ChildProcess;
  let url = "";
  let dir: string;
  before(async () => {
    dir = await tempDir("web-cli-remote");
    dirs.push(dir);
    server = spawn(
      process.execPath,
      [
        "src/cli.ts",
        "serve",
        "--port",
        "0",
        "--embedder",
        "scripted",
        "--index",
        join(dir, "index"),
        "--folder",
        dir,
        "--config",
        await configFile(),
      ],
      { cwd: ROOT, env },
    );
    url = await new Promise<string>((resolve, reject) => {
      let out = "";
      server.stdout?.on("data", (d: Buffer) => {
        out += d.toString();
        const m = /^GroveIndex server at (\S+)$/m.exec(out);
        if (m?.[1] !== undefined) resolve(m[1]);
      });
      server.once("exit", () => reject(new Error(`server exited: ${out}`)));
    });
  });
  after(() => {
    server?.kill("SIGTERM");
  });

  test("the pages go to the remote index", async () => {
    const s = await scratch();
    const r = [
      "--server",
      url,
      "--server-key-env",
      KEY_VAR,
      "--embedder",
      "scripted",
      "--state",
      s.state,
    ];
    const indexed = await json(["index", "--url-file", s.urls, ...r]);
    assert.equal(indexed.written, 2);
    const found = await json(["find", "low", "water", "dawn", ...r]);
    assert.equal(found.hits[0]?.id, web.url("/tides"));
  });
});

test("the package exports the capture pieces", () => {
  const capture: Capture = new ScriptedCapture();
  assert.equal(capture.id, "scripted");
  assert.equal(typeof playwrightCapture, "function");
  assert.equal(typeof webSource, "function");
});
