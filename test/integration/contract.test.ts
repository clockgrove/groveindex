import { createKey } from "../../src/keys.ts";
import { sha256Hex } from "../../src/source.ts";
import { bearer, keys } from "../helpers/access.ts";
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import type { IndexDescription } from "../../src/contract/description.ts";
import type { Index } from "../../src/contract/index-interface.ts";
import type { SyncDocument, SyncWritten } from "../../src/contract/sync.ts";
import { findAcross } from "../../src/find-across.ts";
import { toBase64, waitForJob } from "../../src/portable.ts";
import { pendingSource, syncSource } from "../../src/sync-source.ts";
import { GroveIndexError } from "../../src/errors.ts";
import { LocalIndex } from "../../src/local.ts";
import { ScriptedEmbedder } from "../../src/scripted.ts";
import { MemoryStore } from "../../src/memory-store.ts";
import { openClient } from "../helpers/client.ts";
import { type RunningServer, startServer } from "../../src/server.ts";
import type { Source, SourceDocument } from "../../src/source.ts";
import { cleanup, PROJECT, projectRoot, tempDir, writeFixture } from "../helpers/fixture.ts";
import {
  hostedSource,
  hostedSpace,
  HOSTED_KEY,
  HOSTED_KEY_VARIABLE,
  PNG,
  scriptedRoute,
} from "../helpers/hosted.ts";
import { jsonIndex } from "../helpers/json-index.ts";
import {
  CountingEmbedder,
  FIELDS,
  folderSource,
  HEAD,
  viewSource,
  withHead,
} from "../helpers/source.ts";

const TEST_KEY = bearer;
const KEY_VARIABLE = "GROVEINDEX_CONTRACT_TEST_KEY";
process.env[KEY_VARIABLE] = TEST_KEY;
const LANTERN = "red lantern glowing on a wooden porch";

for (const backend of ["local", "json", "server"] as const) {
  describe(`the index contract over the ${backend} backend`, () => {
    const dirs: string[] = [];
    const locals: LocalIndex[] = [];
    const servers: RunningServer[] = [];
    const embedder = new CountingEmbedder();

    async function open(collection?: string, e = embedder) {
      const dir = await tempDir("contract-store");
      dirs.push(dir);
      const local = await LocalIndex.open({
        dir,
        ...(collection !== undefined && { collection }),
        embedder: e,
        fields: FIELDS,
      });
      locals.push(local);
      if (backend === "server") {
        const server = await startServer({ indexes: [local], keys, host: "127.0.0.1" });
        servers.push(server);
        const remote = await openClient({
          url: server.url,
          keyVariable: KEY_VARIABLE,
          ...(collection !== undefined && { collection }),
        });
        return { dir, local, index: remote as Index };
      }
      return { dir, local, index: backend === "json" ? jsonIndex(local) : (local as Index) };
    }

    let root: string;
    let index: Index;
    let source: Source;
    const sharedDirs: string[] = [];

    before(async () => {
      root = await projectRoot();
      dirs.push(root);
      source = withHead(root);
      ({ index } = await open("project"));
      await syncSource(index, source);
      sharedDirs.push(root);
    });
    after(async () => {
      for (const s of servers) await s.close();
      for (const l of locals) await l.close();
      await cleanup(...dirs);
    });

    /** A fresh, empty index over its own copy of the project. */
    async function fresh(collection = "project") {
      const r = await projectRoot();
      dirs.push(r);
      const o = await open(collection);
      return { root: r, source: withHead(r), ...o };
    }

    it("describes its backend, collection, embedder and fields", async () => {
      const d = await index.describe();
      assert.equal(d.backend, backend === "server" ? "server" : "local");
      assert.equal(d.collection, "project");
      assert.deepEqual(d.embedder, {
        id: embedder.id,
        revision: embedder.revision,
        dimension: embedder.dimension,
        paid: false,
      });
      assert.deepEqual(d.fields, FIELDS);
    });

    it("syncs a source, then writes and embeds nothing the second time", async () => {
      const f = await fresh();
      const first = await syncSource(f.index, f.source);
      assert.equal(first.written, Object.keys(PROJECT).length);
      assert.equal(first.needed.length, 0);
      embedder.reset();
      const again = await syncSource(f.index, f.source);
      assert.equal(again.written, 0);
      assert.equal(embedder.images + embedder.texts, 0);
    });

    it("embeds only the changed document, writes an added one and removes a deleted one", async () => {
      const f = await fresh();
      await syncSource(f.index, f.source);

      embedder.reset();
      await writeFixture(f.root, {
        "pick/lantern.png": {
          caption: "green lantern in a window",
          card: PROJECT["pick/lantern.png"]?.card,
        },
      });
      const changed = await syncSource(f.index, f.source);
      assert.equal(changed.written, 1);
      assert.equal(embedder.images, 1);
      const found = await f.index.find({ words: "green lantern in a window", limit: 1 });
      assert.equal(found.hits[0]?.id, "pick/lantern");

      await writeFixture(f.root, {
        "pick/new.png": {
          caption: "pink balloon over a field",
          card: { kind: "photo", title: "Balloon" },
        },
      });
      assert.equal((await syncSource(f.index, f.source)).written, 1);
      assert.equal((await f.index.status()).documents, Object.keys(PROJECT).length + 1);

      const { rm } = await import("node:fs/promises");
      await rm(`${f.root}/pick/new.png`);
      await rm(`${f.root}/pick/new.card.json`);
      const removed = await syncSource(f.index, f.source);
      assert.equal(removed.removed, 1);
      const after = await f.index.find({ filter: [{ field: "id", op: "=", value: "pick/new" }] });
      assert.equal(after.hits.length, 0);
    });

    it("re-embeds only the view that is new in a multi-view document", async () => {
      const views: { current: Record<string, string> } = {
        current: { front: "turntable front", back: "turntable back" },
      };
      const mtime = { current: 1 };
      const f = await fresh();
      const multi = viewSource(views, mtime);
      assert.equal((await syncSource(f.index, multi)).embeddedImages, 2);
      views.current = { ...views.current, side: "turntable side" };
      mtime.current = 2;
      embedder.reset();
      const result = await syncSource(f.index, multi);
      assert.equal(result.written, 1);
      assert.equal(embedder.images, 1);
    });

    it("asks for the content of new ids and writes nothing for them in the raw protocol", async () => {
      const f = await fresh();
      const documents: SyncDocument[] = (await source.list()).map((d) => ({
        id: d.id,
        uri: d.uri,
        version: d.version,
        ...(d.fields && { fields: d.fields }),
      }));
      const result = (await f.index.sync({ documents })) as SyncWritten;
      assert.deepEqual([...result.needed].sort(), documents.map((d) => d.id).sort());
      assert.equal(result.written, 0);
      assert.equal((await f.index.status()).documents, 0);
    });

    it("records each index's own content hash, never one another index's pending work took", async () => {
      const raw = (sha: string, mtimeMs: number): SyncDocument[] => [
        {
          id: "shared/doc",
          uri: "doc://shared/doc",
          version: `1:${mtimeMs}`,
          fields: { kind: "photo" },
          content: {
            sha256: sha,
            views: [
              { view: "", sha256: sha256Hex(Buffer.from(sha)), image: toBase64(Buffer.from(sha)) },
            ],
          },
        },
      ];
      const a = await open();
      const b = await open();
      const write = async (documents: SyncDocument[]) => {
        const result = await b.index.sync({ documents });
        return "job" in result ? (await waitForJob(b.index, result.job)).committed : result.written;
      };
      await a.index.pending({ documents: raw("content-a", 1) });
      assert.equal(await write(raw("content-b", 1)), 1);
      // B holds content-b, so content-a under a new stat is a change it must write.
      assert.equal(await write(raw("content-a", 2)), 1);
      // On one index, a sync's own hash wins over the one its preceding pending took.
      await b.index.pending({ documents: raw("content-c", 3) });
      assert.equal(await write(raw("content-d", 3)), 1);
      assert.equal(await write(raw("content-c", 4)), 1);
    });

    it("rebuilds a synced collection from scratch through sync and pending", async () => {
      const f = await fresh();
      await syncSource(f.index, f.source);
      const count = Object.keys(PROJECT).length;
      const plain = await pendingSource(f.index, f.source);
      const rebuilding = await pendingSource(f.index, f.source, { rebuild: true });
      assert.equal(plain.images + plain.texts, 0);
      assert.equal(rebuilding.needed.length, 0);
      assert.notEqual(rebuilding.fingerprint, plain.fingerprint);
      const rebuilt = await syncSource(f.index, f.source, { rebuild: true });
      assert.equal(rebuilt.written, count);
      assert.equal(rebuilt.removed, 0);
      const s = await f.index.status();
      assert.equal(s.documents, count);
      assert.equal(s.fresh, true);
      assert.equal((await f.index.find({ words: LANTERN, limit: 1 })).hits[0]?.id, "pick/lantern");
    });

    it("serves a paid embedder: no query embedding, stored images by content, not_indexed otherwise", async () => {
      const paid = Object.assign(new CountingEmbedder(), { paid: true });
      const r = await projectRoot();
      dirs.push(r);
      const p = await open("project", paid);
      await syncSource(p.index, withHead(r));
      assert.equal((await p.index.describe()).embedder.paid, true);

      paid.reset();
      const byWords = await p.index.find({ words: LANTERN, embedQuery: false });
      assert.equal(byWords.hits[0]?.id, "pick/lantern");
      const names = new Set(byWords.hits.flatMap((h) => h.signals.map((s) => s.signal)));
      assert.deepEqual([...names], ["words-fulltext"]);
      const byImage = await p.index.find({ like: { image: toBase64(Buffer.from(LANTERN)) } });
      assert.equal(byImage.hits[0]?.id, "pick/lantern");
      assert.equal(paid.images + paid.texts, 0);

      await assert.rejects(
        p.index.find({ like: { image: toBase64(Buffer.from("never indexed")) } }),
        (e: unknown) => {
          assert.ok(e instanceof GroveIndexError);
          assert.equal(e.code, "invalid_input");
          assert.equal((e.details as { reason?: string }).reason, "not_indexed");
          return true;
        },
      );
      assert.equal(paid.images + paid.texts, 0);

      const rebuilt = await syncSource(p.index, withHead(r), { rebuild: true });
      assert.equal(rebuilt.written, Object.keys(PROJECT).length);
      assert.equal(paid.images, 0, "a paid rebuild keeps the vectors it paid for");
    });

    it("counts pending work without embedding, and none after a sync", async () => {
      const f = await fresh();
      embedder.reset();
      const pending = await pendingSource(f.index, f.source);
      assert.equal(pending.needed.length, 0);
      assert.equal(pending.images, Object.keys(PROJECT).length);
      assert.ok(pending.texts > 0);
      assert.equal(embedder.images, 0);
      assert.equal(embedder.texts, 0);
      await syncSource(f.index, f.source);
      const done = await pendingSource(f.index, f.source);
      assert.equal(done.images, 0);
      assert.equal(done.texts, 0);
    });

    it("finds by words with uri, text, fields and the three word signals", async () => {
      const { hits } = await index.find({ words: LANTERN, include: ["documentText"] });
      const top = hits[0];
      assert.equal(top?.id, "pick/lantern");
      assert.equal(top?.uri, "doc://pick/lantern");
      assert.equal(top?.text, undefined);
      assert.equal(top?.documentText, "A red lantern by the door.");
      assert.equal(top?.fields.kind, "photo");
      assert.equal(top?.fields.title, "Porch lantern");
      const names = top?.signals.map((s) => s.signal) ?? [];
      for (const n of ["words-image", "words-text", "words-fulltext"])
        assert.ok(names.includes(n as never), n);
    });

    it("finds by an id, uri, image or vector example", async () => {
      const byId = await index.find({ like: { id: "pick/lantern" } });
      assert.equal(byId.hits[0]?.id, "pick/lantern");
      assert.ok(byId.hits[0]?.signals.some((s) => s.signal === "example" && s.example === 0));
      const byUri = await index.find({ like: { uri: "doc://pick/lantern" } });
      assert.equal(byUri.hits[0]?.id, "pick/lantern");
      const byImage = await index.find({ like: { image: toBase64(Buffer.from(LANTERN)) } });
      assert.equal(byImage.hits[0]?.id, "pick/lantern");
      const vector = await index.exampleVector({ id: "pick/lantern" });
      assert.ok(vector && vector.length === embedder.dimension);
      const byVector = await index.find({ like: { vector } });
      assert.equal(byVector.hits[0]?.id, "pick/lantern");
    });

    it("names each example in the signals of the hits it ranked", async () => {
      const { hits } = await index.find({
        like: [{ id: "pick/lantern" }, { id: "reference/crystal" }],
      });
      const seen = new Set(
        hits.flatMap((h) => h.signals.filter((s) => s.signal === "example").map((s) => s.example)),
      );
      assert.ok(seen.has(0) && seen.has(1));
      assert.equal(
        hits.find((h) => h.id === "pick/lantern")?.signals.some((s) => s.example === 0),
        true,
      );
      assert.equal(
        hits.find((h) => h.id === "reference/crystal")?.signals.some((s) => s.example === 1),
        true,
      );
    });

    it("combines words, several examples and a field filter", async () => {
      const like = [{ id: "pick/lantern" }, { id: "candidate/lamp" }];
      const viaWhere = await index.find({ words: "lantern lamp", like, where: "kind=photo" });
      assert.ok(viaWhere.hits.length > 0);
      assert.ok(viaWhere.hits.every((h) => h.fields.kind === "photo"));
      const viaFilter = await index.find({
        words: "lantern lamp",
        like,
        filter: [{ field: "kind", op: "in", value: ["photo", "concept"] }],
      });
      assert.ok(viaFilter.hits.length > 0);
      assert.ok(
        viaFilter.hits.every((h) => ["photo", "concept"].includes(h.fields.kind as string)),
      );
    });

    it("rejects an unknown field and an unknown id example as invalid input", async () => {
      await assert.rejects(index.find({ where: "nonsense=1" }), (e: unknown) => {
        assert.ok(e instanceof GroveIndexError);
        assert.equal(e.code, "invalid_input");
        return true;
      });
      await assert.rejects(index.find({ like: { id: "no/such" } }), (e: unknown) => {
        assert.ok(e instanceof GroveIndexError);
        assert.equal(e.code, "invalid_input");
        return true;
      });
    });

    it("returns only plain data, with no local path in any hit", async () => {
      const results: unknown[] = [
        await index.describe(),
        await index.status(),
        await index.outliers({ ids: ["pick/lantern", "pick/bridge", "reference/crystal"] }),
        await pendingSource(index, source),
        await syncSource(index, source),
        await index.find({ words: LANTERN, like: { id: "pick/bridge" } }),
      ];
      for (const r of results) assert.deepEqual(JSON.parse(JSON.stringify(r)), r);
      const { hits } = await index.find({ words: "lantern" });
      assert.ok(hits.length > 0);
      for (const h of hits) {
        assert.equal("path" in h, false);
        assert.equal(JSON.stringify(h).includes(root), false);
        assert.equal(
          Object.values(h.fields).some((v) => typeof v === "string" && v.startsWith("/")),
          false,
        );
      }
    });

    it("ranks the indexed ids by distance without embedding", async () => {
      const ids = ["pick/lantern", "pick/bridge", "reference/crystal", "candidate/lamp"];
      embedder.reset();
      const r = await index.outliers({ ids: [...ids, "no/such"] });
      assert.equal(r.members, ids.length);
      assert.deepEqual(r.ranking.map((m) => m.id).sort(), [...ids].sort());
      assert.equal(embedder.images + embedder.texts, 0);
    });

    it("reports the document count, build head, freshness and embedder", async () => {
      const s = await index.status();
      assert.equal(s.documents, Object.keys(PROJECT).length);
      assert.equal(s.builtFrom?.head, HEAD);
      assert.equal(s.fresh, true);
      assert.equal(s.collection, "project");
      assert.equal(s.embedder.id, embedder.id);
      assert.equal(s.recordedEmbedder?.revision, embedder.revision);
    });

    it("finds across two indexes of distinct collections", async () => {
      const other = await projectRoot({
        "extra/anvil.png": {
          caption: "iron anvil in a forge",
          card: { kind: "tile", title: "Anvil" },
        },
        "extra/lantern.png": {
          caption: LANTERN,
          card: { kind: "photo", title: "Second lantern" },
        },
      });
      dirs.push(other);
      const second = await open("extra");
      await syncSource(second.index, withHead(other));

      const found = await findAcross([index, second.index], { words: LANTERN });
      const collections = new Set(found.hits.map((h) => h.collection));
      assert.deepEqual([...collections].sort(), ["extra", "project"]);
      assert.equal(found.fresh, true);
      assert.deepEqual(found.indexes.map((i) => i.collection).sort(), ["extra", "project"]);

      const viaExample = await findAcross([index, second.index], { like: { id: "extra/anvil" } });
      assert.equal(viaExample.hits[0]?.id, "extra/anvil");
      assert.equal(viaExample.hits[0]?.collection, "extra");
    });

    it("keys a collection by its name, defaulting to default", async () => {
      const f = await fresh("default");
      const unnamed = await LocalIndex.open({ dir: f.dir, embedder, fields: FIELDS });
      locals.push(unnamed);
      assert.equal((await unnamed.describe()).collection, "default");
    });

    it("shows the same documents to two indexes of one collection over different folders", async () => {
      const a = await fresh("shared");
      await syncSource(a.index, a.source);
      const otherRoot = await projectRoot();
      dirs.push(otherRoot);
      const b = await LocalIndex.open({
        dir: a.dir,
        collection: "shared",
        embedder,
        fields: FIELDS,
        source: withHead(otherRoot),
      });
      locals.push(b);
      assert.equal((await b.status()).documents, Object.keys(PROJECT).length);
      assert.equal((await b.find({ words: LANTERN })).hits[0]?.id, "pick/lantern");
    });

    it("leaves every document present after two concurrent syncs on one index", async () => {
      const f = await fresh();
      const results = await Promise.all([
        syncSource(f.index, f.source),
        syncSource(f.index, f.source),
      ]);
      assert.equal(results.length, 2);
      assert.equal((await f.index.status()).documents, Object.keys(PROJECT).length);
    });
  });
}

for (const backend of ["local", "json", "server"] as const) {
  describe(`the index contract with a scripted hosted space over the ${backend} backend`, () => {
    const dirs: string[] = [];
    const locals: LocalIndex[] = [];
    const servers: RunningServer[] = [];
    const bodies: string[] = [];
    const route = scriptedRoute();

    const recordingFetch: typeof fetch = async (input, init) => {
      if (typeof init?.body === "string") bodies.push(init.body);
      return fetch(input, init);
    };

    async function open(collection: string, withSpace = true) {
      const dir = await tempDir("contract-hosted");
      dirs.push(dir);
      const fields = {};
      const local = await LocalIndex.open({
        dir,
        collection,
        embedder: new ScriptedEmbedder(16, { paid: true, inputs: ["text", "image"] }),
        spaces: withSpace ? [hostedSpace(route.factory)] : [],
        fields,
        store: new MemoryStore(),
      });
      locals.push(local);
      if (backend === "server") {
        const server = await startServer({ indexes: [local], keys, host: "127.0.0.1" });
        servers.push(server);
        const remote = await openClient({
          url: server.url,
          keyVariable: KEY_VARIABLE,
          collection,
          fetch: recordingFetch,
        });
        return { local, index: remote as Index };
      }
      return { local, index: backend === "json" ? jsonIndex(local) : (local as Index) };
    }

    const hostedId = (d: IndexDescription) => d.spaces.find((s) => s.hosted)?.id as string;

    after(async () => {
      for (const s of servers) await s.close();
      for (const l of locals) await l.close();
      await cleanup(...dirs);
    });

    it("names the key variable and prices, never the key, and the caller sends no key", async () => {
      const { index } = await open("keys");
      const d = await index.describe();
      const hosted = d.spaces.find((s) => s.hosted)?.hosted;
      assert.equal(hosted?.keyEnv, HOSTED_KEY_VARIABLE);
      assert.ok(hosted?.prices.some((p) => typeof p.usd === "number"));
      await syncSource(index, hostedSource);
      assert.ok(route.keys.length > 0);
      assert.ok(route.keys.every((k) => k === HOSTED_KEY));
      assert.ok(!JSON.stringify(d).includes(HOSTED_KEY));
      assert.ok(!JSON.stringify(await index.status()).includes(HOSTED_KEY));
      if (backend === "server") {
        assert.ok(bodies.length > 0);
        assert.ok(bodies.every((b) => !b.includes(HOSTED_KEY)));
      }
    });

    it("reports pending hosted prices as a local index does, embedding nothing", async () => {
      const { index } = await open("pending");
      const { local: reference } = await open("pending-reference");
      route.sent.length = 0;
      const got = await pendingSource(index, hostedSource);
      const expected = await pendingSource(reference, hostedSource);
      assert.equal(route.sent.length, 0);
      assert.ok(typeof got.price === "object" && got.price.usd > 0);
      assert.deepEqual(got.price, expected.price);
      const id = hostedId(await index.describe());
      const space = got.spaces.find((s) => s.space === id);
      assert.ok(typeof space?.price === "object" && space.price.usd > 0);
      assert.deepEqual(
        space,
        expected.spaces.find((s) => s.space === space?.space),
      );
    });

    it("embeds on sync, and sends words to the space unless told not to", async () => {
      const { index } = await open("find");
      route.sent.length = 0;
      await syncSource(index, hostedSource);
      assert.ok(route.sent.some((s) => s.kind === "image"));
      assert.ok(route.texts().includes("an old stone bridge"));

      route.sent.length = 0;
      await index.find({ words: "quiet harbour at dusk", embedQuery: false });
      assert.equal(route.sent.length, 0);

      const found = await index.find({ words: "quiet harbour at dusk" });
      assert.deepEqual(route.texts(), ["quiet harbour at dusk"]);
      const space = hostedId(await index.describe());
      assert.ok(found.hits.some((h) => h.signals.some((s) => s.space === space)));
    });

    it("embeds an image example for a find across two indexes only with embedQuery", async () => {
      const a = await open("across-a");
      const b = await open("across-b");
      await syncSource(a.index, hostedSource);
      await syncSource(b.index, hostedSource);
      const like = { image: toBase64(PNG) };

      route.sent.length = 0;
      await findAcross([a.index, b.index], { like }).then(
        () => undefined,
        (e) => assert.equal(e.code, "invalid_input"),
      );
      assert.ok(!route.sent.some((s) => s.kind === "image"));

      const found = await findAcross([a.index, b.index], { like, embedQuery: true });
      assert.ok(route.sent.some((s) => s.kind === "image"));
      assert.ok(found.hits.length > 0);
    });

    it("checks drift of the hosted space across the wire only when asked", async () => {
      const { index } = await open("drift");
      await syncSource(index, hostedSource);
      route.sent.length = 0;
      assert.equal((await index.status()).drift, undefined);
      assert.equal(route.sent.length, 0);
      const { drift } = await index.status({ checkDrift: true });
      assert.equal(drift?.length, 1);
      assert.equal(drift?.[0]?.space, hostedId(await index.describe()));
      assert.ok((drift?.[0]?.cosine ?? 0) > 0.999);
      assert.ok(route.sent.length > 0);
    });
  });
}

describe("the local backend's own affordance", () => {
  it("gives source paths for ids when a source is configured", async () => {
    const root = await projectRoot();
    const dir = await tempDir("contract-store");
    const local = await LocalIndex.open({
      dir,
      collection: "project",
      embedder: new CountingEmbedder(),
      fields: FIELDS,
      source: withHead(root),
    });
    try {
      assert.deepEqual(await local.localPaths(["pick/lantern", "no/such"]), {
        "pick/lantern": "pick/lantern.png",
      });
    } finally {
      await local.close();
      await cleanup(root, dir);
    }
  });
});

describe("filtered findAcross on one server", () => {
  const keyVariable = "GIDX_FILTERED_CONTRACT_KEY";
  const locals: LocalIndex[] = [];
  let server: RunningServer;
  let dir: string;
  before(async () => {
    dir = await tempDir("filtered-contract");
    const key = createKey({
      label: "filtered",
      scope: "read",
      baseFilter: [{ field: "groupName", op: "=", value: "shown" }],
    });
    process.env[keyVariable] = key.secret;
    for (const collection of ["first", "second", "other"]) {
      const embedder = new ScriptedEmbedder();
      if (collection === "other") Object.assign(embedder, { id: "other-space" });
      const local = await LocalIndex.open({
        dir,
        collection,
        embedder,
        fields: { groupName: "string" },
      });
      locals.push(local);
      if (collection === "other") continue;
      await local.sync({
        documents: ["shown", "hidden"].map((groupName) => {
          const id = collection + groupName;
          const sha256 = sha256Hex(id);
          return {
            id,
            uri: id,
            version: "1",
            fields: { groupName },
            content: {
              sha256,
              views: [{ view: "v", sha256, image: Buffer.from(id).toString("base64") }],
            },
          };
        }),
      });
    }
    server = await startServer({ indexes: locals, keys: [key.entry] });
  });
  after(async () => {
    await server?.close();
    delete process.env[keyVariable];
    for (const local of locals) await local.close();
    await cleanup(dir);
  });
  const remote = (collection: string) => openClient({ url: server.url, collection, keyVariable });

  it("resolves a visible example once across permitted collections", async () => {
    const indexes = await Promise.all([remote("first"), remote("second")]);
    const result = await findAcross(indexes, { like: { id: "secondshown" } });
    assert.deepEqual(result.hits.map((h) => h.id).sort(), ["firstshown", "secondshown"]);
    await assert.rejects(findAcross(indexes, { like: { id: "secondhidden" } }), {
      code: "invalid_input",
    });
  });

  it("rejects incompatible spaces without disclosing their names", async () => {
    const indexes = await Promise.all([remote("first"), remote("other")]);
    await assert.rejects(findAcross(indexes, { words: "shown" }), {
      code: "embedder_changed",
      message: "The indexes use different embedders.",
      details: {},
    });
  });
});
