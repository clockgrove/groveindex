import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import dns from "node:dns";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import https from "node:https";
import type { AddressInfo, LookupFunction } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { openBlobSource } from "../../src/blob-source.ts";
import { openIndex, ScriptedEmbedder, waitForJob } from "../../src/index.ts";
import { resolveIngestSource } from "../../src/ingest-source.ts";
import { sha256Hex } from "../../src/source.ts";

const body = Buffer.from("source bytes");
const sha256 = sha256Hex(body);

test("ingest reads verified bytes from the selected tenant blob source", async (t) => {
  const uri = await mkdtemp(join(tmpdir(), "ingest-blobs-"));
  t.after(() => rm(uri, { recursive: true, force: true }));
  const source = await openBlobSource({ uri });
  await mkdir(join(uri, "sha256"));
  const path = join(uri, "sha256", sha256);
  await assert.rejects(resolveIngestSource({ sha256 }, source), { code: "hash_unresolvable" });
  await writeFile(path, body);
  const result = await resolveIngestSource({ sha256 }, source);
  assert.equal(result.sha256, sha256);
  assert.deepEqual(Buffer.from(result.bytes), body);
  await writeFile(path, "different");
  await assert.rejects(resolveIngestSource({ sha256 }, source), { code: "hash_mismatch" });
});

test("tenant HTTPS blob reads abort stalled and oversized transfers before completion", async (t) => {
  const cancelled = Promise.withResolvers<boolean>();
  const server = createServer((req, res) => {
    if (req.url === "/large") res.on("close", () => cancelled.resolve(!res.writableEnded));
    if (req.url === "/large") res.write(body);
    else if (req.url === "/good") return res.end(body);
    else if (req.url === "/wrong") return res.end("wrong");
    // An unbounded reader would wait for this final chunk and succeed on /slow.
    const finish = setTimeout(() => res.end(req.url === "/slow" ? body : "more"), 1000);
    res.on("close", () => clearTimeout(finish));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const read = async (path: string, limits = {}) => {
    const source = await openBlobSource({
      uri: "https://blobs.example",
      fetch: (_url, init) => fetch(origin + path, init),
    });
    return resolveIngestSource({ sha256 }, source, limits);
  };
  assert.deepEqual(Buffer.from((await read("/good", { maxBytes: body.length })).bytes), body);
  await assert.rejects(read("/wrong"), { code: "hash_mismatch" });
  await assert.rejects(read("/slow", { timeoutMs: 100 }), { code: "download_failed" });
  await assert.rejects(read("/large", { maxBytes: 2 }), { code: "payload_too_large" });
  assert.equal(await cancelled.promise, true);
});

test("HTTPS ingest pins each hop and bounds the download", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "ingest-tls-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  execFileSync(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "ec",
      "-pkeyopt",
      "ec_paramgen_curve:prime256v1",
      "-nodes",
      "-subj",
      "/CN=ingest.test",
      "-addext",
      "subjectAltName=DNS:ingest.test",
      "-keyout",
      "key",
      "-out",
      "cert",
    ],
    { cwd: dir, stdio: "ignore" },
  );
  const cert = await readFile(join(dir, "cert"));
  const seen: string[] = [];
  const server = https.createServer({ key: await readFile(join(dir, "key")), cert }, (req, res) => {
    seen.push(req.url!);
    const redirect = (location: string) => res.writeHead(302, { location }).end();
    if (req.url === "/metadata") return redirect("https://169.254.169.254/latest");
    if (req.url === "/loop") return redirect("/loop");
    if (req.url === "/redirect") return redirect("/file");
    if (req.url === "/note") return res.end(String.raw`{\rtf1\ansi is on the hinges}`);
    if (req.url === "/stall") return;
    if (req.url === "/chunked") res.writeHead(200);
    res.end(body);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const base = `https://ingest.test:${(server.address() as AddressInfo).port}`;

  const address = "93.184.216.34";
  let answers = [address];
  let rebind = true;
  let lookups = 0;
  t.mock.method(
    dns,
    "lookup",
    (
      host: string,
      options: dns.LookupOptions,
      callback: (e: null, a: dns.LookupAddress[]) => void,
    ) => {
      assert.equal(host, "ingest.test");
      assert.equal(options.all, true);
      lookups++;
      const current = answers;
      if (rebind) answers = ["127.0.0.1"];
      process.nextTick(
        callback,
        null,
        current.map((address) => ({ address, family: 4 })),
      );
    },
  );
  // Route only the checked public socket destination to the local TLS fixture.
  const connect = https.Agent.prototype.createConnection;
  const destinations: string[] = [];
  t.mock.method(
    https.Agent.prototype,
    "createConnection",
    function (this: https.Agent, options: https.RequestOptions) {
      const lookup = options.lookup!;
      const local: LookupFunction = (host, opts, done) =>
        lookup(host, opts, (error, value) => {
          if (error) return done(error, "");
          const addresses = typeof value === "string" ? [value] : value.map((a) => a.address);
          destinations.push(...addresses);
          assert.deepEqual(addresses, [address]);
          if (opts.all) return done(null, [{ address: "127.0.0.1", family: 4 }]);
          done(null, "127.0.0.1", 4);
        });
      return connect.call(this, { ...options, lookup: local, ca: cert });
    },
  );

  for (const url of [
    "http://ingest.test",
    "https://[::1]/",
    "https://user:pass@ingest.test",
    "https://10.0.0.1/",
  ]) {
    await assert.rejects(resolveIngestSource({ url }), { code: "invalid_input" });
  }
  assert.equal(lookups, 0);
  const fetch = (path: string, limits?: { maxBytes?: number; timeoutMs?: number }) => {
    answers = [address];
    return resolveIngestSource({ url: base + path }, undefined, limits);
  };
  await t.test("a redirect to the metadata address fetches no target", async () => {
    await assert.rejects(fetch("/metadata"), { code: "invalid_input" });
    assert.deepEqual(seen, ["/metadata"]);
    assert.deepEqual(destinations, [address]);
  });
  await t.test(
    "a rebound name cannot fetch the redirect target or change the checked socket",
    async () => {
      await assert.rejects(fetch("/redirect"), { code: "invalid_input" });
      assert.deepEqual(seen, ["/metadata", "/redirect"]);
      assert.deepEqual(destinations, [address, address]);
      assert.equal(lookups, 3);
      answers = [address, "192.168.1.1"];
      await assert.rejects(resolveIngestSource({ url: base + "/file" }), { code: "invalid_input" });
      assert.deepEqual(seen, ["/metadata", "/redirect"]);
    },
  );
  rebind = false;
  await assert.rejects(fetch("/loop"), {
    code: "download_failed",
    message: "Too many ingest redirects.",
  });
  assert.equal(seen.filter((path) => path === "/loop").length, 6);
  assert.deepEqual(await fetch("/redirect"), { sha256, bytes: body });
  assert.deepEqual(await fetch("/file", { maxBytes: body.length }), { sha256, bytes: body });
  for (const path of ["/file", "/chunked"]) {
    await assert.rejects(fetch(path, { maxBytes: body.length - 1 }), { code: "payload_too_large" });
  }
  await assert.rejects(fetch("/stall", { timeoutMs: 100 }), {
    code: "download_failed",
    message: "Ingest download timed out.",
  });
  const index = await openIndex({
    backend: "local",
    dir: join(dir, "index"),
    embedder: new ScriptedEmbedder(),
    fields: {},
  });
  try {
    const { job } = await index.submit({
      documents: { id: "note", url: base + "/note", mediaType: "text/plain" },
    });
    assert.equal((await waitForJob(index, job)).outcome, "committed");
    assert.equal((await index.find({ words: "hinges" })).hits[0]?.text, "is on the hinges");
  } finally {
    await index.close();
  }
});
