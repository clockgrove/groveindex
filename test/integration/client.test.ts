import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createRequire } from "node:module";
import { it, type TestContext } from "node:test";
import { build } from "esbuild";
import * as groveindex from "../../src/index.ts";
import { GroveIndexClient } from "../../src/client.ts";
import { createSigningKeyPair } from "../../src/keys.ts";
import { LocalIndex } from "../../src/local.ts";
import { ScriptedEmbedder } from "../../src/scripted.ts";
import { type ServerOptions, startServer } from "../../src/server.ts";
import { sha256Hex } from "../../src/source.ts";
import { bearer, keys } from "../helpers/access.ts";
import { cleanup, cleanupLast, tempDir } from "../helpers/fixture.ts";
import { gidx } from "../helpers/gidx.ts";
import { serveEnv } from "../helpers/serve.ts";

/** The package is CommonJS without types; its default export is the binary's path. */
const workerd: string = createRequire(import.meta.url)("workerd").default;
const NOTE = "A red lantern on the porch.";

async function serve(t: TestContext, options: Partial<ServerOptions> = {}) {
  const dir = await tempDir("client");
  const blobs = join(dir, "blobs");
  await mkdir(join(blobs, "sha256"), { recursive: true });
  await writeFile(join(blobs, "sha256", sha256Hex(NOTE)), NOTE);
  const index = await LocalIndex.open({
    dir: join(dir, "index"),
    embedder: new ScriptedEmbedder(),
    fields: {},
  });
  const server = await startServer({
    indexes: [index],
    keys,
    blobSource: { uri: blobs },
    ...options,
  });
  t.after(async () => {
    await server.close();
    await index.close();
    await cleanup(dir);
  });
  return server;
}

/** Bundles for a runtime with web APIs only: an import of a `node:` module fails the build. */
const bundle = (entry: { stdin: string } | { file: string }) =>
  build({
    ...("file" in entry
      ? { entryPoints: [entry.file] }
      : { stdin: { contents: entry.stdin, resolveDir: import.meta.dirname, loader: "ts" } }),
    bundle: true,
    write: false,
    metafile: true,
    format: "esm",
    platform: "browser",
    logLevel: "silent",
  });

it("bundles for the web from its own sources alone", async () => {
  const root = join(import.meta.dirname, "../..");
  const { metafile } = await bundle({ file: join(root, "src", "client.ts") });
  const outside = Object.keys(metafile.inputs).filter((file) => !/^src\/[\w-]+\.ts$/.test(file));
  assert.deepEqual(outside, []);
  await assert.rejects(bundle({ stdin: 'import "../../src/deadline.ts";' }), /node:async_hooks/);
});

/**
 * Runs a module in workerd on a free port; the worker may call this machine. With a server's URL
 * it is bound to the module as the service GROVEINDEX.
 */
async function runWorker(t: TestContext, script: string, server?: string) {
  const dir = await tempDir("workerd");
  await writeFile(join(dir, "worker.js"), script);
  await writeFile(
    join(dir, "config.capnp"),
    `using Workerd = import "/workerd/workerd.capnp";
const config :Workerd.Config = (
  services = [
    (name = "main", worker = (
      modules = [(name = "worker", esModule = embed "worker.js")],
      compatibilityDate = "2026-01-01",
      bindings = [${server ? '(name = "GROVEINDEX", service = "server")' : ""}],
    )),
    ${server ? `(name = "server", external = (address = "${new URL(server).host}", http = ())),` : ""}
    (name = "internet", network = (allow = ["public", "private"])),
  ],
  sockets = [(name = "http", address = "127.0.0.1:0", http = (), service = "main")],
);
`,
  );
  const child = spawn(workerd, ["serve", "--control-fd=3", join(dir, "config.capnp")], {
    stdio: ["ignore", "inherit", "inherit", "pipe"],
  });
  const exited = once(child, "exit");
  t.after(async () => {
    child.kill();
    await exited;
    await cleanup(dir);
  });
  const [line] = await once(child.stdio[3]!, "data");
  return `http://127.0.0.1:${JSON.parse(String(line)).port}`;
}

it("works inside workerd: find, put, remove, a synced job, collections, warm and errors", async (t) => {
  const server = await serve(t);
  const { outputFiles } = await bundle({
    stdin: `
      import { GroveIndexClient, GroveIndexError, waitForJob } from "../../src/client.ts";
      export default {
        async fetch(request) {
          const { url, key, sha256 } = await request.json();
          const client = new GroveIndexClient({ url, key });
          const out = {};
          out.warm = await client.warm({ deadlineMs: 20000 });
          out.byHash = await client.put({ id: "hash", sha256, mediaType: "image/png" });
          out.byBytes = await client.put({ id: "bytes", bytes: btoa("A blue lamp."), mediaType: "image/png" });
          const listed = { id: "listed", uri: "doc:listed", version: "1", text: "a stone bridge" };
          out.needed = (await client.sync({ documents: [listed] })).needed;
          const content = { sha256, views: [] };
          const { job } = await client.sync({ documents: [{ ...listed, content }] });
          out.job = (await waitForJob(client, job)).outcome;
          out.found = (await client.find({ words: "red lantern", deadlineMs: 20000 })).hits[0].id;
          out.removed = (await client.remove("bytes")).removed;
          out.collections = (await client.collections()).map((c) => [c.name, c.documents]);
          try {
            await client.put({ id: "bad", document: {} });
          } catch (e) {
            out.error = [e instanceof GroveIndexError, e.code, e.details.id];
          }
          return Response.json(out);
        },
      };`,
  });
  const url = await runWorker(t, outputFiles[0]!.text);
  const response = await fetch(url, {
    method: "POST",
    body: JSON.stringify({ url: server.url, key: bearer, sha256: sha256Hex(NOTE) }),
  });
  const text = await response.text();
  assert.equal(response.status, 200, text);
  const { byHash, byBytes, ...out } = JSON.parse(text);
  assert.deepEqual([byHash.writtenIds, byBytes.writtenIds], [["hash"], ["bytes"]]);
  assert.deepEqual(out, {
    warm: {},
    needed: ["listed"],
    job: "committed",
    found: "hash",
    removed: 1,
    collections: [["default", 2]],
    error: [true, "invalid_input", "bad"],
  });
});

it("replaces a document from inside workerd in a gidx serve process", async (t) => {
  const dir = await tempDir("client-serve");
  cleanupLast(t, dir);
  const server = await serveEnv(t, {
    GROVEINDEX_CONFIG_JSON: JSON.stringify({ keys, fields: { state: "string" } }),
    GROVEINDEX_INDEX: join(dir, "store"),
    GROVEINDEX_EMBEDDER: "scripted",
    GROVEINDEX_PORT: "0",
  });
  const { outputFiles } = await bundle({
    stdin: `
      import { GroveIndexClient } from "../../src/client.ts";
      export default {
        async fetch(request) {
          const client = new GroveIndexClient(await request.json());
          const find = async (query) =>
            (await client.find({ mode: "keyword", ...query })).hits.map((h) => [h.id, h.text, h.fields.state, h.metadata]);
          const state = (value) => [{ field: "state", op: "=", value }];
          const versions = [
            { id: "a", markdown: "A red lantern.", fields: { state: "draft" }, metadata: { v: 1, old: true } },
            { id: "a", markdown: "A stone bridge.", fields: { state: "final" }, metadata: { v: 2 } },
          ];
          const out = [];
          for (const version of versions) {
            await client.put(version);
            out.push({
              lantern: await find({ words: "lantern" }),
              bridge: await find({ words: "bridge" }),
              draft: await find({ words: "a red stone", filter: state("draft") }),
              documents: (await client.collections())[0].documents,
            });
          }
          return Response.json(out);
        },
      };`,
  });
  const response = await fetch(await runWorker(t, outputFiles[0]!.text), {
    method: "POST",
    body: JSON.stringify({ url: server.url, key: bearer }),
  });
  const text = await response.text();
  assert.equal(response.status, 200, text);
  const first = [["a", "A red lantern.\n", "draft", { v: 1, old: true }]];
  const second = [["a", "A stone bridge.\n", "final", { v: 2 }]];
  assert.deepEqual(JSON.parse(text), [
    { lantern: first, bridge: [], draft: first, documents: 1 },
    { lantern: [], bridge: second, draft: [], documents: 1 },
  ]);
});

it("reaches a server through a service binding, which needs no address", async (t) => {
  const server = await serve(t);
  const { outputFiles } = await bundle({
    stdin: `
      import { GroveIndexClient } from "../../src/client.ts";
      export default {
        async fetch(request, env) {
          const client = new GroveIndexClient({
            url: "https://groveindex.internal",
            key: await request.text(),
            fetch: (url, init) => env.GROVEINDEX.fetch(url, init),
          });
          await client.put({ id: "note", markdown: "A red lantern." });
          return Response.json((await client.find({ words: "red lantern" })).hits[0].id);
        },
      };`,
  });
  const url = await runWorker(t, outputFiles[0]!.text, server.url);
  const response = await fetch(url, { method: "POST", body: bearer });
  assert.equal(await response.text(), '"note"');
});

it("mints a token inside workerd that the server accepts", async (t) => {
  const signer = createSigningKeyPair({ maxTokenLifetimeS: 120 });
  const server = await serve(t, {
    signingKeys: [signer.entry],
    tokenLifetimeCeilingS: 120,
  });
  await new GroveIndexClient({ url: server.url, key: bearer }).put({ id: "a", markdown: NOTE });
  const { outputFiles } = await bundle({
    stdin: `
      import { GroveIndexClient, mintToken } from "../../src/client.ts";
      export default {
        async fetch(request) {
          const { url, privateKey, keyId } = await request.json();
          const expiresAt = Math.floor(Date.now() / 1000) + 60;
          const key = await mintToken({ privateKey, keyId, expiresAt, collections: ["default"] });
          const { hits } = await new GroveIndexClient({ url, key }).find({ words: "lantern" });
          return Response.json(hits.map((h) => h.id));
        },
      };`,
  });
  const response = await fetch(await runWorker(t, outputFiles[0]!.text), {
    method: "POST",
    body: JSON.stringify({
      url: server.url,
      privateKey: signer.secret,
      keyId: signer.entry.keyId,
    }),
  });
  assert.equal(await response.text(), '["a"]');
});

it("reaches a server through a given fetch, with no port open", async (t) => {
  const server = await serve(t, { listen: false });
  const client = new GroveIndexClient({
    url: "http://index.internal",
    key: bearer,
    fetch: (input, init) => server.fetch(new Request(input, init)),
  });
  await client.put({ id: "a", markdown: NOTE });
  assert.equal((await client.find({ words: "lantern" })).hits[0]?.id, "a");
});

/** A server that gives these answers in turn, then an empty success. */
function stub(answers: (() => Response | Promise<Response>)[]) {
  const calls: { path: string; at: number; body: Record<string, unknown> }[] = [];
  const client = new GroveIndexClient({
    url: "http://stub",
    key: "key",
    fetch: async (input, init) => {
      const path = String(input).split("/").pop() as string;
      calls.push({ path, at: performance.now(), body: JSON.parse(String(init?.body ?? "{}")) });
      return (await answers.shift()?.()) ?? Response.json({});
    },
  });
  return { client, calls };
}
const refusal =
  (status: number, code: string, details = {}) =>
  () =>
    Response.json({ error: { code, message: code, details } }, { status });
const unreachable = () => Promise.reject(new TypeError("fetch failed"));
const gateway = () => new Response("Bad gateway", { status: 502 });

it("tries reads again, and a write only when the writer refused it", async () => {
  const reads = stub([unreachable, gateway, refusal(429, "quota_exceeded")]);
  await reads.client.warm();
  assert.equal(reads.calls.length, 4);

  const locked = stub([refusal(409, "store_locked")]);
  await locked.client.remove("a");
  assert.equal(locked.calls.length, 2);
  const busy = stub([refusal(429, "quota_exceeded", { retryAfterMs: 300 })]);
  await busy.client.warm();
  assert.ok(busy.calls[1]!.at - busy.calls[0]!.at >= 295);

  for (const answer of [unreachable, gateway, refusal(503, "unavailable")]) {
    const write = stub([answer]);
    await assert.rejects(write.client.remove("a"));
    assert.equal(write.calls.length, 1);
  }
  const final = stub([refusal(400, "invalid_input")]);
  await assert.rejects(final.client.warm(), { code: "invalid_input" });
  assert.equal(final.calls.length, 1);

  const spent = stub(Array.from({ length: 9 }, () => unreachable));
  await assert.rejects(spent.client.warm(), { code: "remote_failed" });
  assert.equal(spent.calls.length, 4);
});

it("ends a read at its deadline or signal, here or on the server, with one error", async () => {
  const expired = { code: "deadline_exceeded" };
  const never = () => new Promise<Response>(() => {});
  const hung = stub([never]);
  await assert.rejects(hung.client.find({ words: "a", deadlineMs: 50 }), expired);
  const sent = hung.calls[0]!.body.deadlineMs as number;
  assert.ok(sent > 0 && sent <= 50);

  const late = stub([refusal(504, "deadline_exceeded")]);
  await assert.rejects(late.client.find({ words: "a", deadlineMs: 5000 }), expired);
  assert.equal(late.calls.length, 1);

  const waiting = stub([refusal(429, "quota_exceeded", { retryAfterMs: 60000 })]);
  const timers = () => process.getActiveResourcesInfo().filter((r) => r === "Timeout").length;
  const before = timers();
  await assert.rejects(waiting.client.warm({ deadlineMs: 50 }), expired);
  await new Promise(setImmediate);
  assert.equal(timers(), before, "the wait to retry ends with the read");

  const controller = new AbortController();
  const aborted = stub([never]).client.status({ signal: controller.signal });
  controller.abort();
  await assert.rejects(aborted, expired);
});

it("calls no surface remote", async () => {
  const names = Object.keys(groveindex).filter((name) => /remote/i.test(name));
  assert.deepEqual(names, []);
  const { stdout } = await gidx(["--help"]);
  assert.match(stdout, /--server <url>/);
  assert.doesNotMatch(stdout, /--remote/);
  await assert.rejects(groveindex.openIndex({ backend: "remote" } as never), {
    code: "invalid_input",
  });
});

it("sends an unconfirmed sync again for up to 10 minutes, and nothing else", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 0 });
  let sent = 0;
  const client = (details: object, retries?: number) =>
    new GroveIndexClient({
      url: "http://groveindex.test",
      key: bearer,
      ...(retries !== undefined && { retries }),
      fetch: async () => {
        sent++;
        t.mock.timers.tick(60_000);
        const error = { code: "unavailable", message: "Not confirmed.", hint: "Again.", details };
        return Response.json({ error }, { status: 503 });
      },
    });
  const failed = { code: "unavailable", hint: "Again." };
  await assert.rejects(client({ unconfirmed: true }).sync({ documents: [] }), failed);
  assert.equal(sent, 10);
  for (const refused of [
    () => client({ unconfirmed: true }, 0).sync({ documents: [] }),
    () => client({}).sync({ documents: [] }),
    () => client({ unconfirmed: true }).put({ id: "a", markdown: "a" }),
  ]) {
    sent = 0;
    await assert.rejects(refused(), failed);
    assert.equal(sent, 1);
  }
});
