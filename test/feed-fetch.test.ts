import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { GroveIndexError } from "../src/errors.ts";
import { isPublicAddress, urlCache } from "../src/feed-fetch.ts";

const body = Buffer.from("episode bytes ".repeat(100));
const sha = createHash("sha256").update(body).digest("hex");
const etag = '"v1"';
const lastModified = "Wed, 01 Jan 2025 00:00:00 GMT";

const seen: Record<string, string | string[] | undefined>[] = [];
let base = "";
let dir = "";
const server = createServer((req, res) => {
  seen.push({ ...req.headers, url: req.url });
  if (req.url === "/file") {
    if (req.headers["if-none-match"] === etag) {
      res.writeHead(304);
      return res.end();
    }
    res.writeHead(200, { etag, "last-modified": lastModified, "content-type": "audio/mpeg" });
    return res.end(body);
  }
  if (req.url === "/redirect") {
    res.writeHead(302, { location: "/file" });
    return res.end();
  }
  if (req.url === "/loop") {
    res.writeHead(302, { location: "/loop" });
    return res.end();
  }
  res.writeHead(404);
  res.end("no");
});

before(async () => {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => {
  server.closeAllConnections();
  server.close();
});

async function fresh(): Promise<string> {
  dir = await mkdtemp(join(tmpdir(), "feed-fetch-"));
  seen.length = 0;
  return dir;
}

async function code(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    assert.ok(error instanceof GroveIndexError, String(error));
    return error.code;
  }
  return "none";
}

describe("urlCache", () => {
  it("transfers once, then revalidates with the validators and gets 304", async () => {
    const root = await fresh();
    const cache = urlCache(root);
    const first = await cache.get(`${base}/file`);
    assert.equal(first.fetched, true);
    assert.equal(first.sha256, sha);
    assert.equal(first.path, join(root, "sha256", sha));
    assert.equal(first.contentType, "audio/mpeg");
    assert.equal(first.size, body.length);
    assert.deepEqual(await readFile(first.path), body);
    assert.deepEqual(Buffer.from(await cache.read(first)), body);

    const second = await cache.get(`${base}/file`);
    assert.equal(second.fetched, false);
    assert.equal(second.sha256, sha);
    assert.equal(seen.length, 2);
    assert.equal(seen[1]?.["if-none-match"], etag);
    assert.equal(seen[1]?.["if-modified-since"], lastModified);
    assert.equal(seen[1]?.["user-agent"], "GroveIndex");

    const third = await cache.get(`${base}/file`, { revalidate: false });
    assert.equal(third.fetched, false);
    assert.equal(seen.length, 2);
    await rm(root, { recursive: true });
  });

  it("follows a redirect, bounds loops, and fails on 404", async () => {
    const root = await fresh();
    const cache = urlCache(root);
    assert.equal((await cache.get(`${base}/redirect`)).sha256, sha);
    assert.equal(await code(cache.get(`${base}/loop`)), "download_failed");
    assert.equal(await code(cache.get(`${base}/missing`)), "download_failed");
    assert.equal(await code(cache.get("ftp://example.com/x")), "invalid_input");
    await rm(root, { recursive: true });
  });

  it("aborts past maxBytes and leaves no body", async () => {
    const root = await fresh();
    const cache = urlCache(root);
    assert.equal(await code(cache.get(`${base}/file`, { maxBytes: 10 })), "download_failed");
    assert.deepEqual(await readdir(join(root, "sha256")), []);
    assert.deepEqual(
      (await readdir(root)).filter((n) => n.endsWith(".part")),
      [],
    );
    await rm(root, { recursive: true });
  });

  it("with publicOnly refuses non-public targets without connecting", async () => {
    const root = await fresh();
    const cache = urlCache(root, { publicOnly: true });
    for (const url of [
      "http://example.com/x",
      `${base}/file`,
      "https://127.0.0.1/x",
      "https://[::1]/x",
      "https://169.254.169.254/x",
      "https://10.1.2.3/x",
      "https://192.168.1.1/x",
      "https://localhost/x",
    ]) {
      assert.equal(await code(cache.get(url)), "invalid_input", url);
    }
    assert.equal(seen.length, 0);
    await rm(root, { recursive: true });
  });
});

describe("isPublicAddress", () => {
  const table: [string, boolean][] = [
    ["8.8.8.8", true],
    ["2606:4700::1111", true],
    ["0.0.0.0", false],
    ["127.0.0.1", false],
    ["10.0.0.1", false],
    ["172.16.0.1", false],
    ["172.32.0.1", true],
    ["192.168.0.1", false],
    ["169.254.169.254", false],
    ["100.64.0.1", false],
    ["224.0.0.1", false],
    ["255.255.255.255", false],
    ["::", false],
    ["::1", false],
    ["fe80::1", false],
    ["fc00::1", false],
    ["ff02::1", false],
    ["2001:db8::1", false],
    ["::ffff:127.0.0.1", false],
    ["::ffff:7f00:1", false],
    ["::ffff:8.8.8.8", true],
    ["64:ff9b::8.8.8.8", true],
    ["64:ff9b::7f00:1", false],
    ["not an ip", false],
    ["", false],
  ];
  for (const [ip, expected] of table) {
    it(`${JSON.stringify(ip)} is ${expected ? "public" : "not public"}`, () => {
      assert.equal(isPublicAddress(ip), expected);
    });
  }
});
