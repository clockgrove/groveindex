import { S3Client } from "@aws-sdk/client-s3";
import { bearer, keys } from "./helpers/access.ts";
import assert from "node:assert/strict";
import { readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { it } from "node:test";
import { setImmediate } from "node:timers/promises";
import { lock } from "../src/ledger-lock.ts";
import type { LanceCommit } from "../src/lance-commit.ts";
import { LocalIndex } from "../src/local.ts";
import { withServerHttp } from "../src/open-store.ts";
import { ScriptedEmbedder } from "../src/scripted.ts";
import { stealLease } from "./helpers/steal-lease.ts";
import { startConditionalS3 } from "./helpers/conditional-s3.ts";
import { mcpHttpHandler } from "../src/mcp.ts";
import { DEFAULT_BODY_LIMIT } from "../src/push.ts";
import { startServer } from "../src/server.ts";
import { sha256Hex } from "../src/source.ts";
import { Tenant } from "../src/tenant.ts";
import { cleanup, tempDir } from "./helpers/fixture.ts";

it("isolates tenant table handles, cached vectors and pending writes across two roots", async (t) => {
  const dirs = await Promise.all([tempDir("tenant-a"), tempDir("tenant-b")]);
  const open = (dir: string) => Tenant.open({ store: { dir }, embedder: "scripted" });
  const [a, b] = await Promise.all([open(dirs[0]!), open(dirs[1]!)]);
  t.after(async () => {
    await Promise.all([a.close(), b.close()]);
    await cleanup(...dirs);
  });
  const left = a.indexes.get("default")!;
  const right = b.indexes.get("default")!;
  assert.notEqual(left, right);
  const bytes = Buffer.from("red lantern on a wooden porch");
  const hash = sha256Hex(bytes);
  await left.sync({
    documents: [
      {
        id: "porch",
        uri: "doc://porch",
        version: "1",
        fields: {},
        content: {
          sha256: hash,
          views: [{ view: "v", sha256: hash, image: bytes.toString("base64") }],
        },
      },
    ],
  });
  assert.deepEqual((await left.heldViews({ views: [hash] })).views, [hash]);
  assert.deepEqual((await right.heldViews({ views: [hash] })).views, []);
  assert.equal((await left.status()).documents, 1);
  assert.equal((await right.status()).documents, 0);

  const gate = Promise.withResolvers<void>();
  const order: string[] = [];
  const pending = a.queued(() => gate.promise);
  const next = a.queued(async () => order.push("a"));
  const other = b.queued(async () => order.push("b"));
  await setImmediate();
  const early = [...order];
  gate.resolve();
  await Promise.all([pending, next, other]);
  assert.deepEqual(early, ["b"]);
  assert.deepEqual(order, ["b", "a"]);
});

it("startServer builds one default tenant and enforces its request byte limit after authentication", async (t) => {
  const dir = await tempDir("tenant-server");
  const opened = t.mock.method(Tenant, "open");
  const server = await startServer({
    store: { dir },
    collection: "photos",
    embedder: "scripted",
    keys,
    bodyLimit: 2,
  });
  t.after(async () => {
    await server.close();
    await cleanup(dir);
  });
  const post = (body: string, key = bearer) =>
    fetch(`${server.url}/v1/collections/photos/describe`, {
      method: "POST",
      headers: { authorization: `Bearer ${key}` },
      body,
    });
  assert.equal((await post("{} ", "wrong")).status, 401);
  const exact = await post("{}");
  assert.equal(exact.status, 200);
  assert.equal(((await exact.json()) as { collection: string }).collection, "photos");
  const over = await post("{} ");
  assert.equal(over.status, 413);
  assert.deepEqual(await over.json(), {
    error: {
      code: "payload_too_large",
      message: "The request body is over the limit of 2 bytes.",
      details: { limit: 2 },
    },
  });
  assert.equal(opened.mock.callCount(), 1);
  assert.equal((await opened.mock.calls[0]!.result)!.name, "default");
});

it("rejects invalid body limits and accepts exactly 256 MiB", async () => {
  const options = { indexes: [], keys };
  for (const bodyLimit of [0, -1, 1.5, NaN, DEFAULT_BODY_LIMIT + 1]) {
    await assert.rejects(startServer({ ...options, bodyLimit }), { code: "invalid_input" });
  }
  const server = await startServer({ ...options, bodyLimit: 256 * 1024 * 1024 });
  await server.close();
});

async function tool(tenant: Tenant, name: string, args: object) {
  const response = await tenant.mcp!(
    new Request("http://localhost/mcp", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name, arguments: args },
      }),
    }),
  );
  const body = (await response.json()) as { result?: { isError?: boolean } };
  assert.ok(body.result && !body.result.isError, JSON.stringify(body));
}

it("isolates MCP conversion ledgers for the same folder across two store roots", async (t) => {
  const folder = await tempDir("tenant-folder");
  const dirs = await Promise.all([tempDir("tenant-one"), tempDir("tenant-two")]);
  t.after(() => cleanup(folder, ...dirs));
  await writeFile(join(folder, "page.html"), "<html><body>Green lantern</body></html>");
  const states: string[] = [];
  for (const dir of dirs) {
    const tenant = await Tenant.open({
      store: { dir },
      embedder: "scripted",
      mcpForIndex: (index, state) => {
        states.push(state);
        return mcpHttpHandler(() => ({ folder, index: async () => index }));
      },
    });
    t.after(() => tenant.close());
    await tool(tenant, "index", {});
    assert.deepEqual(await readdir(join(states.at(-1)!, "conversions", "folders")), [
      sha256Hex(folder) + ".json",
    ]);
  }
  assert.notEqual(states[0], states[1]);
});

it("routes a direct library MCP put through the tenant write queue", async (t) => {
  const dir = await tempDir("tenant-mcp");
  const owner = await Tenant.open({ store: { dir }, embedder: "scripted" });
  const index = owner.indexes.get("default")!;
  const tenant = await Tenant.open({
    indexes: [index],
    mcp: mcpHttpHandler(() => ({ folder: dir, index: async () => index })),
  });
  t.after(async () => {
    await tenant.close();
    await owner.close();
    await cleanup(dir);
  });
  const queued = t.mock.method(tenant, "queued");
  await tool(tenant, "put", { documents: [{ id: "note", markdown: "green lantern" }] });
  assert.equal(queued.mock.callCount(), 1);
  assert.equal((await index.status()).documents, 1);
});

it("rejects distinct supplied store roots even with unique collections", async (t) => {
  const dirs = await Promise.all([tempDir("tenant-red"), tempDir("tenant-blue")]);
  const tenants = await Promise.all(
    dirs.map((dir, i) =>
      Tenant.open({
        store: { dir },
        collection: ["red", "blue"][i]!,
        embedder: "scripted",
      }),
    ),
  );
  t.after(async () => {
    await Promise.all(tenants.map((tenant) => tenant.close()));
    await cleanup(...dirs);
  });
  const indexes = tenants.flatMap((tenant) => [...tenant.indexes.values()]);
  await assert.rejects(
    startServer({ indexes, keys }).then((server) => server.close()),
    { code: "invalid_input" },
  );
});

it("shutdown drains only the active write and rejects pending and new jobs", async () => {
  const tenant = await Tenant.open({ store: { memory: true }, embedder: "scripted" });
  const entered = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<number>();
  const active = tenant.queued(() => {
    entered.resolve();
    return gate.promise;
  });
  const pending = tenant.queued(async () => assert.fail("pending job started"));
  await entered.promise;
  const closed = tenant.close();
  const refused = assert.rejects(pending, { code: "unavailable" });
  await assert.rejects(
    tenant.queued(async () => 0),
    { code: "unavailable" },
  );
  gate.resolve(7);
  assert.equal(await active, 7);
  await Promise.all([closed, refused]);
});

it("batches S3 writes under one lease and passes it between supplied collection handles", async (t) => {
  const { bucket, endpoint, region, credentials, puts } = await startConditionalS3(t);
  const dir = await tempDir("tenant-s3");
  const store = withServerHttp({
    uri: `s3://${bucket}/index`,
    options: { endpoint, region },
    credentialsEnv: { accessKeyId: "KEY", secretAccessKey: "SECRET" },
    env: { KEY: credentials.accessKeyId, SECRET: credentials.secretAccessKey },
  });
  const open = (collection: string) =>
    LocalIndex.open({
      collection,
      dir,
      store,
      fields: {},
      embedder: new ScriptedEmbedder(),
      lockTimeoutMs: 0,
      source: { list: async () => [], load: async () => assert.fail("empty source") },
    });
  const first = await open("first");
  const second = await open("second");
  const tenant = await Tenant.open({ indexes: [first, second] });
  t.after(async () => {
    first.close();
    second.close();
    await cleanup(dir);
  });
  const held = await lock(dir, "step");
  t.after(() => held.release());
  const leases = () => puts.filter((p) => p.key.endsWith("lease.json")).map((p) => p.status);
  try {
    const index = tenant.served(first);
    const both = await Promise.all([index.remove("x"), index.remove("y")]);
    assert.deepEqual(
      both.map((r) => r.removed),
      [0, 0],
    );
    assert.deepEqual(leases(), [200]);
    assert.equal((await tenant.served(second).find({})).fresh, false);
    assert.equal((await tenant.served(second).remove("z")).removed, 0);
    assert.deepEqual(leases(), [200, 200, 200]);
  } finally {
    await tenant.close();
  }
  assert.deepEqual(leases(), [200, 200, 200, 200]);
  assert.equal((await first.status()).documents, 0);
});

it("recovers an interrupted reset through a supplied collection with different fields", async (t) => {
  const { bucket, endpoint, region, credentials, puts } = await startConditionalS3(t);
  const dir = await tempDir("tenant-replay");
  const store = withServerHttp({
    uri: `s3://${bucket}/index`,
    options: { endpoint, region },
    credentialsEnv: { accessKeyId: "KEY", secretAccessKey: "SECRET" },
    env: { KEY: credentials.accessKeyId, SECRET: credentials.secretAccessKey },
  });
  const open = (collection: string, fields: Record<string, "string">) =>
    LocalIndex.open({
      collection,
      dir,
      store,
      fields,
      embedder: new ScriptedEmbedder(8),
      source: { list: async () => [], load: async () => assert.fail("empty source") },
    });
  const first = await open("first", { label: "string" });
  const second = await open("second", {});
  const tenant = await Tenant.open({ indexes: [first, second] });
  const client = new S3Client({
    endpoint,
    region,
    credentials,
    forcePathStyle: true,
    maxAttempts: 1,
  });
  t.after(async () => {
    client.destroy();
    first.close();
    second.close();
    await cleanup(dir);
  });
  try {
    const writer = first.leasedStore!;
    const saved = { head: "saved", at: "then" };
    await tenant.queued(
      () =>
        writer.batch(async () => {
          await writer.putSources([
            { tree: "first", path: "a", origin: "push", version: "1", sha256: "a", meta: "m" },
          ]);
          await writer.recordBuiltFrom("first", saved);
        }),
      first,
    );

    // The lease goes between the sources and built deletes.
    const lease = { Bucket: bucket, Key: "index/_groveindex/lease.json" };
    stealLease(t, { puts, client, lease }, "sources_");
    await assert.rejects(
      tenant.queued(() => writer.reset({ keepVectors: true }), first),
      { code: "unavailable" },
    );
    assert.deepEqual(await writer.builtFrom("first"), saved);
    assert.equal((await tenant.served(second).remove("absent")).removed, 0);
    assert.equal(await writer.builtFrom("first"), undefined);
  } finally {
    await tenant.close();
  }
});

it("answers a put in a bucket before its upkeep, and lets a waiting one through", {
  timeout: 120_000,
}, async (t) => {
  const { bucket, endpoint, region, credentials } = await startConditionalS3(t);
  const dir = await tempDir("tenant-upkeep");
  const store = withServerHttp({
    uri: `s3://${bucket}/index`,
    options: { endpoint, region },
    credentialsEnv: { accessKeyId: "KEY", secretAccessKey: "SECRET" },
    env: { KEY: credentials.accessKeyId, SECRET: credentials.secretAccessKey },
  });
  const open = () =>
    LocalIndex.open({
      collection: "notes",
      dir,
      store,
      fields: {},
      embedder: new ScriptedEmbedder(),
      source: { list: async () => [], load: async () => assert.fail("empty source") },
    });
  const first = await open();
  const tenant = await Tenant.open({ indexes: [first] });
  t.after(async () => {
    first.close();
    await cleanup(dir);
  });
  const index = tenant.served(first);
  const lance = first.leasedStore!;
  const optimize = lance.optimize.bind(lance);
  const gate = Promise.withResolvers<void>();
  const begun = Promise.withResolvers<void>();
  let runs = 0;
  lance.optimize = async () => {
    runs++;
    await optimize();
  };
  const upkeep = lance.upkeep.bind(lance);
  lance.upkeep = async (pause) => {
    runs++;
    begun.resolve();
    await gate.promise;
    return upkeep(pause);
  };
  const found = async (query: string) => (await index.find({ words: query })).hits[0]?.id;

  await index.put([{ id: "a", markdown: "red lanterns" }]);
  assert.equal(await found("lanterns"), "a");
  await begun.promise;
  // One that comes during the upkeep waits for it, never beside it.
  let answered = false;
  let left = 0;
  const next = index.put([{ id: "b", markdown: "blue kettles" }]).then(() => {
    answered = true;
    left = lance["untended"].size;
  });
  await setImmediate();
  assert.equal(answered, false);
  gate.resolve();
  await next;
  assert.equal(await found("kettles"), "b");
  assert.ok(left > 0, "it waits for one table, not for all of them");
  while (lance["untended"].size) await tenant.queued(async () => {}, first);
  assert.ok(runs > 1);

  // Pruning stops after a table while a write waits, and goes on after it.
  let waits = true;
  let looks = 1;
  const pause = () => waits;
  assert.equal(await tenant.queued(() => first.tend({ pause }), first), true);
  await index.put([{ id: "c", markdown: "green ladders" }]);
  assert.equal(await found("ladders"), "c");
  while (await tenant.queued(() => first.tend({ pause }), first)) looks++;
  assert.ok(looks > 1);
  waits = false;
  assert.equal(await tenant.queued(() => first.tend({ pause }), first), false);

  // A server that stops starts no upkeep that still waits, and gives the lease back.
  await index.put([{ id: "d", markdown: "white fences" }]);
  const turn = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const busy = tenant.queued(() => {
    turn.resolve();
    return release.promise;
  });
  await turn.promise;
  const before = runs;
  first.afterWrite!();
  const closed = tenant.close();
  release.resolve();
  await Promise.all([busy, closed]);
  assert.equal(runs, before);
  // Written directly again, the index does its own upkeep.
  const direct = runs;
  await first.put([{ id: "f", markdown: "purple doors" }]);
  assert.equal(runs, direct + 1);
  await lance.releaseLease();
  const again = await open();
  t.after(() => again.close());
  await again.put([{ id: "e", markdown: "yellow boats" }]);
  assert.equal((await again.find({ words: "fences" })).hits[0]?.id, "d");
});

it("prunes for each collection that was opened apart, and goes on after one that fails", {
  timeout: 120_000,
}, async (t) => {
  const { bucket, endpoint, region, credentials } = await startConditionalS3(t);
  const dir = await tempDir("tenant-prune");
  const store = withServerHttp({
    uri: `s3://${bucket}/index`,
    options: { endpoint, region },
    credentialsEnv: { accessKeyId: "KEY", secretAccessKey: "SECRET" },
    env: { KEY: credentials.accessKeyId, SECRET: credentials.secretAccessKey },
  });
  const open = (collection: string) =>
    LocalIndex.open({
      collection,
      dir,
      store,
      fields: {},
      embedder: new ScriptedEmbedder(),
      source: { list: async () => [], load: async () => assert.fail("empty source") },
    });
  const [first, second] = [await open("first"), await open("second")];
  const looks = [first, second].map((index) => t.mock.method(index, "tend", async () => false));
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const tenant = await Tenant.open({ indexes: [first, second] });
  tenant.begin();
  t.mock.timers.tick(30_000);
  t.mock.timers.reset();
  t.after(async () => {
    first.close();
    second.close();
    await cleanup(dir);
  });
  while (!looks[1]!.mock.callCount()) await setImmediate();
  assert.equal(looks[0]!.mock.callCount(), 1);
  for (const look of looks) look.mock.restore();
  const pause = () => false;
  const due = () => second.leasedStore!.eraseDue();
  await tenant.served(second).put([{ id: "a", markdown: "red lanterns" }]);
  assert.equal(await due(), true);
  const remote = Reflect.get(second.leasedStore!, "remote") as LanceCommit;
  const errand = t.mock.method(remote, "errand", async () => {
    throw new Error("no");
  });
  const tend = () => tenant.queued(() => second.tend({ pause }), second);
  await assert.rejects(tend(), /no/);
  errand.mock.restore();
  assert.equal(await due(), false, "a pruning that failed waits for more writes");
  await tenant.close();
});
