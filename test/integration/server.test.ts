import { bearer, keys } from "../helpers/access.ts";
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { connect } from "@lancedb/lancedb";
import { FOLDER_FORMAT_VERSION } from "../../src/index-format.ts";
import { Tenant } from "../../src/tenant.ts";
import type { Index } from "../../src/contract/index-interface.ts";
import type { SyncRequest } from "../../src/contract/sync.ts";
import { findAcross } from "../../src/find-across.ts";
import { syncSource } from "../../src/sync-source.ts";
import { GroveIndexError } from "../../src/errors.ts";
import { FOLDER_FIELDS, folderSource } from "../../src/folder.ts";
import { LocalIndex } from "../../src/local.ts";
import { openClient } from "../helpers/client.ts";
import { type RunningServer, startServer } from "../../src/server.ts";
import { type Source, type SourceDocument, sha256Hex } from "../../src/source.ts";
import { cleanup, PROJECT, projectRoot, tempDir } from "../helpers/fixture.ts";
import { CountingEmbedder, FIELDS, viewSource, withHead } from "../helpers/source.ts";
import { own } from "../../src/own.ts";

const TEST_KEY = bearer;
const KEY_VARIABLE = "GROVEINDEX_SERVER_TEST_KEY";
const WRONG_KEY_VARIABLE = "GROVEINDEX_SERVER_TEST_WRONG_KEY";
process.env[KEY_VARIABLE] = TEST_KEY;
process.env[WRONG_KEY_VARIABLE] = "not-the-key";

const LANTERN = "red lantern glowing on a wooden porch";
const COUNT = Object.keys(PROJECT).length;

class OtherRevisionEmbedder extends CountingEmbedder {
  override readonly revision = "other-revision" as "1";
}

interface Recorded {
  op: string;
  body: SyncRequest & { views?: string[] };
}

function recordingFetch() {
  const requests: Recorded[] = [];
  const fetcher: typeof fetch = (input, init) => {
    // Media goes as raw bytes in requests of its own: each is counted as a part.
    const part = /\/parts\/[0-9a-f]{64}$/.test(String(input));
    if (part && init?.method === "PUT") requests.push({ op: "part", body: { documents: [] } });
    else if (!part)
      requests.push({
        op: String(input).split("/").pop() as string,
        body: JSON.parse(String(init?.body ?? "null")),
      });
    return globalThis.fetch(input, init);
  };
  return { requests, fetcher };
}

/** A document's views of one sync body, whatever documents carry content. */
const contentViews = (r: Recorded) =>
  r.body.documents.flatMap((d) => (d.content ? d.content.views : []));

describe("a GroveIndex server over loopback HTTP", () => {
  const dirs: string[] = [];
  const locals: LocalIndex[] = [];
  const servers: RunningServer[] = [];

  after(async () => {
    for (const s of servers) await s.close();
    for (const l of locals) await l.close();
    await cleanup(...dirs);
  });

  async function local(collection: string, embedder = new CountingEmbedder()) {
    const dir = await tempDir("server-store");
    dirs.push(dir);
    const index = await LocalIndex.open({
      dir,
      collection,
      embedder,
      fields: FIELDS,
    });
    locals.push(index);
    return index;
  }

  async function serve(index: Index) {
    const server = await startServer({ indexes: [index], keys, host: "127.0.0.1" });
    servers.push(server);
    return server;
  }

  async function project() {
    const root = await projectRoot();
    dirs.push(root);
    return withHead(root);
  }

  it("refuses a newer format on describe through a served index wrapper", async (t) => {
    const dir = await tempDir("wrapped");
    dirs.push(dir);
    const tenant = await Tenant.open({ store: { dir }, embedder: "scripted" });
    t.after(() => tenant.close());
    const index = tenant.served(tenant.indexes.get("default")!);
    await index.put({ id: "note", markdown: LANTERN });
    const db = await connect(dir);
    try {
      const table = await db.openTable("index_format");
      await table.update({ values: { formatVersion: FOLDER_FORMAT_VERSION + 1 } });
      table.close();
    } finally {
      db.close();
    }
    const { url } = await serve(index);
    const response = await fetch(url + "/v1/collections/default/describe", {
      method: "POST",
      headers: { authorization: `Bearer ${TEST_KEY}` },
    });
    assert.equal(response.status, 409);
    const body = (await response.json()) as { error: { code: string } };
    assert.equal(body.error.code, "index_format_unsupported");
  });

  it("admits the format check and read in one tenant slot", async (t) => {
    const index = await local("project");
    const server = await startServer({
      indexes: [index],
      keys,
      queryCaps: { maxConcurrentReads: 1 },
    });
    servers.push(server);
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const checks = t.mock.method(index, "format");
    const describe = index.describe.bind(index);
    t.mock.method(index, "describe", async () => {
      entered.resolve();
      await release.promise;
      return describe();
    });
    const post = (op: string) =>
      fetch(`${server.url}/v1/collections/project/${op}`, {
        method: "POST",
        headers: { authorization: `Bearer ${TEST_KEY}` },
      });
    const first = post("describe");
    await entered.promise;
    try {
      assert.equal((await post("status")).status, 429);
      assert.equal(checks.mock.callCount(), 1);
    } finally {
      release.resolve();
      assert.equal((await first).status, 200);
    }
  });

  it("refuses a missing or wrong key with unauthorized before any work", async () => {
    const inner = await local("project");
    const calls: string[] = [];
    const spy = own<Index>(
      "index",
      Object.fromEntries(
        [
          "describe",
          "status",
          "sync",
          "pending",
          "heldViews",
          "find",
          "exampleVector",
          "outliers",
        ].map((m) => [
          m,
          (...args: unknown[]) => {
            calls.push(m);
            return (inner as unknown as Record<string, (...a: unknown[]) => unknown>)[m]?.(...args);
          },
        ]),
      ) as unknown as Index,
    );
    const { url } = await serve(spy);
    calls.length = 0;

    for (const op of ["describe", "sync"]) {
      for (const headers of [
        {},
        { authorization: "Bearer not-the-key" },
        { authorization: TEST_KEY },
      ]) {
        const response = await fetch(`${url}/v1/collections/project/${op}`, {
          method: "POST",
          headers,
          body: op === "sync" ? "{not json" : "{}",
        });
        assert.equal(response.status, 401);
        const body = (await response.json()) as { error: { code: string } };
        assert.equal(body.error.code, "unauthorized");
      }
    }
    assert.deepEqual(calls, []);

    const accepted = await fetch(`${url}/v1/collections/project/describe`, {
      method: "POST",
      headers: { authorization: `Bearer ${TEST_KEY}` },
      body: "{}",
    });
    assert.equal(accepted.status, 200);
    assert.deepEqual(calls, ["describe"]);

    const remote = await openClient({
      url,
      keyVariable: WRONG_KEY_VARIABLE,
      collection: "project",
    });
    await assert.rejects(remote.find({ words: LANTERN }), (e: unknown) => {
      assert.ok(e instanceof GroveIndexError);
      assert.equal(e.code, "unauthorized");
      return true;
    });
  });

  it("refuses to start without an API key", async () => {
    const inner = await local("project");
    await assert.rejects(startServer({ indexes: [inner], keys: [] }), (e: unknown) => {
      assert.ok(e instanceof GroveIndexError);
      assert.equal(e.code, "invalid_input");
      return true;
    });
  });

  it("carries errors across intact: code, message, hint and details", async () => {
    const embedder = new CountingEmbedder();
    const inner = await local("project", embedder);
    await syncSource(inner, await project());
    const { url } = await serve(inner);
    const remote = await openClient({
      url,
      keyVariable: KEY_VARIABLE,
      collection: "project",
    });

    const sync: SyncRequest = {
      documents: [
        {
          id: "x/doc",
          uri: "doc://x/doc",
          version: "1:1",
          content: {
            sha256: "abc",
            views: [{ view: "", sha256: "abc" }],
            textVectors: { scripted: new Array(embedder.dimension).fill(0.1) },
          },
        },
      ],
      vectorsBy: [{ id: "scripted", revision: "other-revision" }],
    };
    const calls: [string, (i: Index) => Promise<unknown>][] = [
      ["unknown field", (i) => i.find({ where: "nosuchfield = 1" })],
      ["unknown id example", (i) => i.find({ like: { id: "no/such" } })],
      ["foreign embedder", (i) => i.sync(sync)],
    ];
    const codes = new Set<string>();
    for (const [name, call] of calls) {
      const viaLocal = await call(inner).then(
        () => assert.fail(`${name} did not fail locally`),
        (e: unknown) => e as GroveIndexError,
      );
      const viaRemote = await call(remote).then(
        () => assert.fail(`${name} did not fail remotely`),
        (e: unknown) => e as GroveIndexError,
      );
      assert.ok(viaLocal instanceof GroveIndexError, name);
      assert.ok(viaRemote instanceof GroveIndexError, name);
      assert.equal(viaRemote.code, viaLocal.code, name);
      assert.equal(viaRemote.message, viaLocal.message, name);
      assert.equal(viaRemote.hint, viaLocal.hint, name);
      assert.deepEqual(viaRemote.details, viaLocal.details, name);
      codes.add(viaRemote.code);
    }
    assert.deepEqual([...codes].sort(), ["embedder_changed", "invalid_input"]);
  });

  it("rejects a caller whose embedder is not the server's before sending anything", async () => {
    const inner = await local("project");
    const { url } = await serve(inner);
    const { requests, fetcher } = recordingFetch();
    const remote = await openClient({
      url,
      keyVariable: KEY_VARIABLE,
      collection: "project",
      embedder: new OtherRevisionEmbedder(),
      fetch: fetcher,
    });
    await assert.rejects(syncSource(remote, await project()), (e: unknown) => {
      assert.ok(e instanceof GroveIndexError);
      assert.equal(e.code, "embedder_changed");
      return true;
    });
    assert.equal((await inner.status()).documents, 0);
    assert.equal(
      requests.some((r) => r.op === "sync" && r.body.documents.some((d) => d.content)),
      false,
    );
  });

  it("embeds the same plain text whether the caller or the server does it", async () => {
    const texts = async (caller: boolean) => {
      const seen: string[] = [];
      class Listening extends CountingEmbedder {
        override embedTexts(batch: string[]) {
          seen.push(...batch);
          return super.embedTexts(batch);
        }
      }
      const [store, dir, stateDir] = [
        await tempDir("text-store"),
        await tempDir("text-folder"),
        await tempDir("text-state"),
      ];
      dirs.push(store, dir, stateDir);
      const index = await LocalIndex.open({
        dir: store,
        collection: "project",
        embedder: caller ? new CountingEmbedder() : new Listening(),
        fields: FOLDER_FIELDS,
      });
      locals.push(index);
      const { url } = await serve(index);
      const remote = await openClient({
        url,
        keyVariable: KEY_VARIABLE,
        collection: "project",
        ...(caller && { embedder: new Listening() }),
      });
      await writeFile(
        join(dir, "trees.md"),
        "# Trees\n\n| Name | Fruit |\n| - | - |\n| Rowan | **red** |\n",
      );
      await syncSource(remote, folderSource(dir, { stateDir }));
      return seen.filter(Boolean).sort();
    };
    const own = await texts(true);
    assert.deepEqual(own, await texts(false));
    assert.ok(
      own.some((t) => t.includes("Name: Rowan; Fruit: red")),
      own.join("\n"),
    );
  });

  it("lets the caller embed: vectors, fields and text cross, no media, and unchanged sends nothing", async () => {
    const serverEmbedder = new CountingEmbedder();
    const callerEmbedder = new CountingEmbedder();
    assert.equal(callerEmbedder.id, serverEmbedder.id);
    assert.equal(callerEmbedder.revision, serverEmbedder.revision);
    const inner = await local("project", serverEmbedder);
    const { url } = await serve(inner);
    const { requests, fetcher } = recordingFetch();
    const remote = await openClient({
      url,
      keyVariable: KEY_VARIABLE,
      collection: "project",
      embedder: callerEmbedder,
      fetch: fetcher,
    });
    const source = await project();

    const first = await syncSource(remote, source);
    assert.equal(first.written, COUNT);
    assert.equal(serverEmbedder.images, 0);
    assert.equal(serverEmbedder.texts, 0);
    assert.ok(callerEmbedder.images > 0);
    assert.ok(callerEmbedder.texts > 0);

    const syncs = requests.filter((r) => r.op === "sync");
    const withContent = syncs.filter((r) => r.body.documents.some((d) => d.content));
    assert.ok(withContent.length > 0);
    for (const r of syncs) {
      for (const view of contentViews(r)) assert.equal("image" in view, false);
    }
    for (const r of withContent) {
      assert.deepEqual(r.body.vectorsBy, [
        { id: callerEmbedder.id, revision: callerEmbedder.revision },
      ]);
      for (const d of r.body.documents.filter((x) => x.content)) {
        assert.equal(d.content?.textVectors?.[callerEmbedder.id]?.length, callerEmbedder.dimension);
        assert.ok(d.content?.views.length);
        for (const v of d.content?.views ?? []) {
          assert.equal(v.vectors?.[callerEmbedder.id]?.length, callerEmbedder.dimension);
        }
      }
    }

    const reference = await local("reference");
    await syncSource(reference, source);
    const wanted = await reference.find({ words: LANTERN });
    const found = await remote.find({ words: LANTERN });
    assert.equal(found.hits[0]?.id, "pick/lantern");
    assert.deepEqual(
      found.hits.map((h) => h.id),
      wanted.hits.map((h) => h.id),
    );

    requests.length = 0;
    serverEmbedder.reset();
    callerEmbedder.reset();
    const again = await syncSource(remote, source);
    assert.equal(again.written, 0);
    const resent = requests.filter((r) => r.op === "sync");
    assert.ok(resent.length > 0);
    for (const r of resent)
      assert.equal(
        r.body.documents.some((d) => d.content),
        false,
      );
    assert.equal(
      requests.some((r) => r.op === "held-views"),
      false,
    );
    assert.equal(serverEmbedder.images + serverEmbedder.texts, 0);
    assert.equal(callerEmbedder.images + callerEmbedder.texts, 0);
  });

  it("lets the server embed: only media views it does not hold are sent, and unchanged sends nothing", async () => {
    const serverEmbedder = new CountingEmbedder();
    const inner = await local("project", serverEmbedder);
    const { url } = await serve(inner);
    const { requests, fetcher } = recordingFetch();
    const remote = await openClient({
      url,
      keyVariable: KEY_VARIABLE,
      collection: "project",
      fetch: fetcher,
    });

    const first = await syncSource(remote, await project());
    assert.equal(first.written, COUNT);
    assert.ok(requests.some((r) => r.op === "part"));
    assert.ok(requests.some((r) => r.op === "sync" && contentViews(r).some((v) => v.part)));
    assert.ok(serverEmbedder.images > 0);

    const views = { current: { front: "turntable front", side: "turntable side" } };
    const mtime = { current: 1 };
    const turntable = viewSource(views, mtime);
    assert.equal((await syncSource(remote, turntable)).embeddedImages, 2);

    views.current = { ...views.current, back: "turntable back" } as typeof views.current;
    mtime.current = 2;
    requests.length = 0;
    serverEmbedder.reset();
    const changed = await syncSource(remote, turntable);
    assert.equal(changed.written, 1);
    assert.equal(serverEmbedder.images, 1);

    const contentRound = requests.filter((r) => r.op === "sync" && contentViews(r).length > 0);
    assert.equal(contentRound.length, 1);
    const sent = contentViews(contentRound[0] as Recorded);
    assert.deepEqual(sent.map((v) => v.view).sort(), ["back", "front", "side"]);
    for (const v of sent) {
      assert.equal(v.sha256, sha256Hex(Buffer.from(`turntable ${v.view}`)));
      assert.equal("image" in v, false);
      assert.equal("part" in v, v.view === "back");
    }
    assert.equal(requests.filter((r) => r.op === "part").length, 1);
    const asked = requests.filter((r) => r.op === "held-views");
    assert.equal(asked.length, 1);
    assert.deepEqual([...(asked[0]?.body.views ?? [])].sort(), sent.map((v) => v.sha256).sort());

    requests.length = 0;
    serverEmbedder.reset();
    const again = await syncSource(remote, turntable);
    assert.equal(again.written, 0);
    for (const r of requests.filter((x) => x.op === "sync")) {
      assert.equal(
        r.body.documents.some((d) => d.content),
        false,
      );
    }
    assert.equal(
      requests.some((r) => r.op === "held-views" || r.op === "part"),
      false,
    );
    assert.equal(serverEmbedder.images + serverEmbedder.texts, 0);
  });

  it("lets two callers sync at once: both succeed and no document is lost", async () => {
    const inner = await local("project");
    const { url } = await serve(inner);
    const open = () => openClient({ url, keyVariable: KEY_VARIABLE, collection: "project" });
    const [a, b] = await Promise.all([open(), open()]);
    const [sourceA, sourceB] = [await project(), await project()];

    const results = await Promise.all([syncSource(a, sourceA), syncSource(b, sourceB)]);
    assert.equal(results.length, 2);
    assert.equal((await a.status()).documents, COUNT);
    assert.equal((await b.find({ words: LANTERN })).hits[0]?.id, "pick/lantern");
  });

  it("coordinates two callers syncing two collections of one store at once", async () => {
    const dir = await tempDir("server-store");
    dirs.push(dir);
    const open = async (collection: string) => {
      const index = await LocalIndex.open({
        dir,
        collection,
        embedder: new CountingEmbedder(),
        fields: FIELDS,
      });
      locals.push(index);
      return index;
    };
    const server = await startServer({
      indexes: [await open("a"), await open("b")],
      keys,
      host: "127.0.0.1",
    });
    servers.push(server);
    const remote = (collection: string) =>
      openClient({ url: server.url, keyVariable: KEY_VARIABLE, collection });
    const [a, b] = await Promise.all([remote("a"), remote("b")]);

    await Promise.all([syncSource(a, await project()), syncSource(b, await project())]);
    assert.equal((await a.status()).documents, COUNT);
    assert.equal((await b.status()).documents, COUNT);
  });

  it("answers one query across a local and a remote index", async () => {
    const a = await local("a");
    const b = await local("b");
    const { url } = await serve(b);
    const remote = await openClient({ url, keyVariable: KEY_VARIABLE, collection: "b" });
    await syncSource(a, await project());
    await syncSource(remote, await project());

    const found = await findAcross([a, remote], { words: LANTERN });
    assert.deepEqual([...new Set(found.hits.map((h) => h.collection))].sort(), ["a", "b"]);
    assert.deepEqual(found.indexes.map((i) => [i.collection, i.backend]).sort(), [
      ["a", "local"],
      ["b", "server"],
    ]);

    const byExample = await findAcross([a, remote], { like: { id: "pick/lantern" } });
    assert.equal(byExample.hits[0]?.id, "pick/lantern");
    assert.deepEqual([...new Set(byExample.hits.map((h) => h.collection))].sort(), ["a", "b"]);
  });
});

describe("a GroveIndex server's /mcp route", () => {
  const servers: RunningServer[] = [];
  after(async () => {
    for (const s of servers) await s.close();
  });

  async function start(withMcp: boolean) {
    const seen: { method: string; body: string }[] = [];
    const server = await startServer({
      indexes: [],
      keys,
      port: 0,
      ...(withMcp && {
        mcp: async (request: Request) => {
          seen.push({ method: request.method, body: await request.text() });
          return Response.json({ ok: true, method: request.method });
        },
      }),
    });
    servers.push(server);
    return { url: server.url, seen };
  }

  const auth = { authorization: `Bearer ${TEST_KEY}` };

  it("refuses a request without the key before the handler", async () => {
    const { url, seen } = await start(true);
    const response = await fetch(`${url}/mcp`, { method: "POST", body: "{}" });
    assert.equal(response.status, 401);
    assert.equal(
      ((await response.json()) as { error: { code: string } }).error.code,
      "unauthorized",
    );
    assert.deepEqual(seen, []);
  });

  it("hands GET and POST requests with the key to the handler", async () => {
    const { url, seen } = await start(true);
    const get = await fetch(`${url}/mcp`, { headers: auth });
    assert.deepEqual(await get.json(), { ok: true, method: "GET" });
    const post = await fetch(`${url}/mcp`, { method: "POST", headers: auth, body: '{"a":1}' });
    assert.deepEqual(await post.json(), { ok: true, method: "POST" });
    assert.deepEqual(seen, [
      { method: "GET", body: "" },
      { method: "POST", body: '{"a":1}' },
    ]);
  });

  it("is a 404 when no handler is given", async () => {
    const { url } = await start(false);
    const response = await fetch(`${url}/mcp`, { headers: auth });
    assert.equal(response.status, 404);
  });
});
