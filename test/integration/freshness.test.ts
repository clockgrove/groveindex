import type { AudioInput } from "@clockgrove/groveconvert/media";
import { spokenWav } from "../helpers/wav.ts";
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { appendFile, readFile, rm, unlink, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { describe, it } from "node:test";
import type { SearchIndex } from "../../src/find.ts";
import { pendingWork, refreshTree } from "../../src/indexer.ts";
import { GroveIndexError } from "../../src/errors.ts";
import { tryLock } from "../../src/ledger-lock.ts";
import { MemoryStore } from "../../src/memory-store.ts";
import {
  ScriptedAudioEmbedder,
  ScriptedEmbedder,
  ScriptedTranscriber,
} from "../../src/scripted.ts";
import type { Source } from "../../src/source.ts";
import {
  cleanup,
  fixtureRepo,
  git,
  COLLECTION,
  openEngine,
  openIndex,
  snapshot,
  tempDir,
  treeKey,
  writeFixture,
} from "../helpers/fixture.ts";
import { CountingEmbedder, FIELDS, folderSource } from "../helpers/source.ts";

const run = promisify(execFile);
const N = Object.keys(COLLECTION).length;
const uris = async (index: SearchIndex, q: Parameters<SearchIndex["find"]>[0] = {}) =>
  (await index.find({ limit: 100, ...q })).hits.map((h) => h.uri).sort();

describe("freshness", () => {
  it("reads and hashes each stale file once across the plan and the index that follows", async () => {
    const repo = await fixtureRepo();
    const store = await tempDir("store");
    const { index, embedder } = await openIndex(store, repo);
    try {
      await index.find({});
      const base = folderSource(repo);
      let loads = 0;
      const source = { ...base, load: (item: never) => (loads++, base.load(item)) };
      await writeFile(join(repo, "tiles/stone-bridge.png"), "a new bridge");
      await appendFile(join(repo, "photos/quoted.png"), "");
      const touched = new Date(Date.now() + 5000);
      await utimes(join(repo, "photos/quoted.png"), touched, touched);
      const o = {
        store: index.store,
        embedders: [embedder],
        source,
        fields: FIELDS,
        tree: index.tree,
      };
      await pendingWork(o);
      assert.equal(loads, 2, "the plan loads both stale files");
      const hashes = index.store.pendingHashes?.get(source);
      assert.equal(hashes?.size, 2);
      const other = new MemoryStore();
      assert.notEqual(other.pendingHashes, new MemoryStore().pendingHashes);
      assert.equal(other.pendingHashes.has(source), false);
      await refreshTree(o);
      assert.equal(hashes?.size, 0);
      assert.equal(loads, 3, "the index loads only the changed one; the touched one is skipped");
    } finally {
      await index.close();
      await cleanup(repo, store);
    }
  });

  it("embeds nothing for an unchanged tree and exactly the changed, added or deleted file", async () => {
    const repo = await fixtureRepo();
    const store = await tempDir("store");
    const { index, embedder } = await openIndex(store, repo);
    try {
      await index.find({ words: "lantern" });
      // Four still images and three turntable views; seven card texts, minus none shared.
      assert.equal(embedder.images, N - 1 + 3);
      assert.equal(embedder.texts, N + 1); // the card texts and the query

      embedder.reset();
      const before = await snapshot(store);
      const r = await index.find({ words: "lantern" });
      assert.equal(r.fresh, true);
      assert.equal(embedder.images, 0);
      assert.equal(embedder.texts, 1); // the query alone
      assert.deepEqual(await snapshot(store), before, "an unchanged tree writes nothing");

      // Changed: new bytes, same card.
      embedder.reset();
      await writeFile(join(repo, "tiles/stone-bridge.png"), "wooden bridge over a canyon at dusk");
      await index.find({ words: "canyon dusk" });
      assert.equal(embedder.images, 1);
      assert.equal(embedder.texts, 1); // the query; the card text is cached
      const [canyon] = await embedder.inner.embedImages([Buffer.from("canyon dusk")]);
      const byLook = await index.store.query({
        vector: { space: embedder.id, value: canyon! },
        limit: 1,
      });
      assert.equal(byLook[0]?.row.uri, "doc://tiles/stone-bridge");

      // Touched, same bytes: nothing embedded.
      embedder.reset();
      await writeFile(join(repo, "tiles/stone-bridge.png"), "wooden bridge over a canyon at dusk");
      await index.find({});
      assert.equal(embedder.images + embedder.texts, 0);

      // Added.
      embedder.reset();
      await writeFixture(repo, {
        "photos/anvil.png": { caption: "iron anvil", card: { kind: "photo", text: "An anvil." } },
      });
      const hits = (await index.find({ words: "iron anvil", limit: 1 })).hits;
      assert.deepEqual([embedder.images, embedder.texts], [1, 2]);
      assert.equal(hits[0]?.uri, "doc://photos/anvil");

      // A card edit alone re-embeds only its text.
      embedder.reset();
      await writeFile(
        join(repo, "photos/anvil.card.json"),
        JSON.stringify({ kind: "photo", text: "A blacksmith's anvil." }),
      );
      await index.find({});
      assert.deepEqual([embedder.images, embedder.texts], [0, 1]);

      // Deleted: its rows are gone, nothing embedded.
      embedder.reset();
      await unlink(join(repo, "photos/anvil.png"));
      await unlink(join(repo, "models/lantern-turntable.png"));
      const left = await uris(index);
      assert.equal(left.length, N - 1);
      assert.ok(!left.includes("doc://photos/anvil"));
      assert.ok(!left.includes("doc://models/lantern-turntable"));
      assert.equal(embedder.images + embedder.texts, 0);
      const raw = await index.store.query({
        filter: [{ field: "path", op: "=", value: "models/lantern-turntable.png" }],
        limit: 10,
      });
      assert.deepEqual(raw, [], "every view's row is removed");
      assert.equal((await index.store.sources(index.tree)).length, N - 1);
    } finally {
      await index.close();
      await cleanup(repo, store);
    }
  });

  it("embeds nothing on switching to a branch whose files were seen before", async () => {
    const repo = await fixtureRepo();
    const store = await tempDir("store");
    const { index, embedder } = await openIndex(store, repo);
    try {
      await index.find({});
      git(repo, "checkout", "-q", "-b", "feature");
      await writeFile(join(repo, "photos/crystal-cave.png"), "green crystal shard on moss");
      await rm(join(repo, "tiles"), { recursive: true });
      await writeFixture(repo, {
        "photos/well.png": { caption: "village well", card: { kind: "photo", text: "A well." } },
      });
      git(repo, "add", "-A");
      git(repo, "commit", "-q", "-m", "feature");
      embedder.reset();
      const onFeature = await uris(index);
      assert.ok(embedder.images > 0, "the feature branch has new content");
      assert.ok(onFeature.includes("doc://photos/well"));
      assert.ok(!onFeature.includes("doc://tiles/stone-bridge"));

      embedder.reset();
      git(repo, "checkout", "-q", "main");
      const onMain = await uris(index);
      assert.deepEqual([embedder.images, embedder.texts], [0, 0]);
      assert.ok(onMain.includes("doc://tiles/stone-bridge"));
      assert.ok(!onMain.includes("doc://photos/well"));
      const main = await index.find({});
      assert.equal(main.builtFrom?.head, git(repo, "rev-parse", "HEAD").trim());

      embedder.reset();
      git(repo, "checkout", "-q", "feature");
      assert.deepEqual(await uris(index), onFeature);
      assert.deepEqual([embedder.images, embedder.texts], [0, 0]);
    } finally {
      await index.close();
      await cleanup(repo, store);
    }
  });

  it("keeps separate rows for two work trees of one repository", async () => {
    const repo = await fixtureRepo();
    const store = await tempDir("store");
    const second = join(await tempDir("wt"), "second");
    git(repo, "worktree", "add", "-q", "-b", "other", second);
    await writeFixture(second, {
      "photos/well.png": { caption: "village well", card: { kind: "photo", text: "A well." } },
    });
    await unlink(join(second, "photos/quoted.png"));
    const a = await openIndex(store, repo);
    const b = await openIndex(store, second);
    try {
      assert.notEqual(a.index.tree, b.index.tree);
      assert.equal(a.index.tree, treeKey(repo));
      const inA = await uris(a.index);
      const inB = await uris(b.index);
      assert.ok(inA.includes("doc://photos/quoted") && !inA.includes("doc://photos/well"));
      assert.ok(inB.includes("doc://photos/well") && !inB.includes("doc://photos/quoted"));
      // Each tree has a cache of its own.
      assert.equal(b.embedder.images, N - 1 + 3);
      // Removing a file in one tree leaves the other's row.
      await unlink(join(second, "tiles/stone-bridge.png"));
      assert.ok(!(await uris(b.index)).includes("doc://tiles/stone-bridge"));
      assert.ok((await uris(a.index)).includes("doc://tiles/stone-bridge"));
      // Every tree in the store.
      const everywhere = await a.index.find({ allTrees: true, limit: 100 });
      assert.equal(everywhere.hits.length, N + (N - 1)); // one tree lost quoted, gained well, lost bridge
    } finally {
      await a.index.close();
      await b.index.close();
      await cleanup(repo, store, join(second, ".."));
    }
  });

  it("judges each embedder revision's freshness by its own sources", async () => {
    const repo = await fixtureRepo();
    const store = await tempDir("store");
    const first = await openIndex(store, repo);
    await first.index.find({});
    await first.index.close();
    const other = new CountingEmbedder();
    Object.defineProperty(other, "revision", { value: "2" });
    const second = await openIndex(store, repo, other);
    try {
      await second.index.find({});
      await writeFile(join(repo, "tiles/stone-bridge.png"), "wooden bridge over a canyon at dusk");
      await second.index.find({});
    } finally {
      await second.index.close();
    }
    const again = await openIndex(store, repo);
    try {
      const r = await again.index.find({});
      assert.equal(r.fresh, true);
      assert.equal(again.embedder.images, 1, "the first revision re-embeds the changed file");
      const [canyon] = await again.embedder.inner.embedImages([
        Buffer.from("wooden bridge over a canyon at dusk"),
      ]);
      const byLook = await again.index.store.query({
        vector: { space: again.embedder.id, value: canyon! },
        limit: 1,
      });
      assert.equal(byLook[0]?.row.uri, "doc://tiles/stone-bridge");
      assert.ok((byLook[0]?.score ?? 0) > 0.99);
    } finally {
      await again.index.close();
      await cleanup(repo, store);
    }
  });
});

/** Another process that holds the folder's step lock until it is killed. */
const holdStep = (store: string) =>
  spawn(process.execPath, [join(import.meta.dirname, "../helpers/hold-lock.ts"), store, "step"], {
    stdio: ["ignore", "pipe", "inherit"],
  });

describe("the write lock", () => {
  it("answers at once with fresh false and writes nothing while another process holds it", async () => {
    const repo = await fixtureRepo();
    const store = await tempDir("store");
    const { index, embedder } = await openIndex(store, repo);
    let holder: ReturnType<typeof holdStep> | undefined;
    try {
      const first = await index.find({ words: "lantern" });
      holder = holdStep(store);
      await once(holder.stdout!, "data");
      await writeFile(join(repo, "tiles/stone-bridge.png"), "a changed bridge");
      await appendFile(join(repo, "photos/quoted.png"), " changed");
      embedder.reset();
      const before = await snapshot(store);
      const started = performance.now();
      const r = await index.find({ words: "lantern" });
      const ms = performance.now() - started;
      assert.equal(r.fresh, false);
      assert.deepEqual(r.hits, first.hits, "answers from the current table");
      assert.equal(embedder.images, 0);
      assert.equal(embedder.texts, 1, "only the query is embedded");
      assert.deepEqual(await snapshot(store), before, "nothing is written");
      assert.ok(ms < 2000, `returned in ${ms} ms`);

      // A writer waits its turn and gives up at its timeout.
      const waiting = await openEngine({
        dir: store,
        embedder,
        source: folderSource(repo),
        fields: FIELDS,
        tree: treeKey(repo),
        lockTimeoutMs: 200,
      });
      await assert.rejects(
        waiting.index(),
        (e) => e instanceof GroveIndexError && e.code === "store_locked",
      );
      await waiting.close();

      // Once released, the next query is fresh again.
      holder.kill("SIGKILL");
      await once(holder, "exit");
      const after = await index.find({ words: "lantern" });
      assert.equal(after.fresh, true);
      assert.equal(embedder.images, 2);
    } finally {
      holder?.kill("SIGKILL");
      await index.close();
      await cleanup(repo, store);
    }
  });

  it("a query against a store another process holds before its first build answers empty", async () => {
    const repo = await fixtureRepo();
    const store = await tempDir("store");
    const holder = holdStep(store);
    const ended = once(holder, "exit");
    try {
      await once(holder.stdout!, "data");
      const { index } = await openIndex(store, repo);
      const r = await index.find({ words: "lantern" });
      assert.deepEqual([r.fresh, r.hits, r.builtFrom], [false, [], undefined]);
      const files = (await snapshot(store)).map((l) => l.split(" ")[0]);
      assert.deepEqual(
        files.filter((name) => name?.includes(".lance")),
        [],
        "no table is created",
      );
      await index.close();
    } finally {
      holder.kill("SIGKILL");
      await ended;
      await cleanup(repo, store);
    }
  });

  it("two writer processes in turn both finish with every row present", async () => {
    const one = await fixtureRepo();
    const two = await fixtureRepo({
      "a/well.png": { caption: "village well", card: { kind: "photo" } },
      "a/cart.png": { caption: "hay cart", card: { kind: "photo" } },
    });
    const store = await tempDir("store");
    try {
      const writer = join(import.meta.dirname, "../fixtures/writer.ts");
      const results = await Promise.all(
        [one, two, one].map((tree) => run(process.execPath, [writer, store, tree])),
      );
      const written = results.map((r) => JSON.parse(r.stdout).written as number);
      // Whichever of the two writers of `one` ran second found nothing left to do.
      assert.deepEqual(
        [...written].sort((x, y) => x - y),
        [0, 2, N],
      );
      const a = await openEngine({
        dir: store,
        embedder: new ScriptedEmbedder(),
        source: folderSource(one),
        fields: FIELDS,
        tree: treeKey(one),
      });
      const b = await openEngine({
        dir: store,
        embedder: new ScriptedEmbedder(),
        source: folderSource(two),
        fields: FIELDS,
        tree: treeKey(two),
      });
      assert.equal(
        (
          await a.store.query({
            filter: [{ field: "tree", op: "=", value: a.tree }],
            kinds: ["image"],
            limit: 100,
          })
        ).length,
        N - 1 + 3,
      );
      assert.equal(
        (
          await b.store.query({
            filter: [{ field: "tree", op: "=", value: b.tree }],
            kinds: ["image"],
            limit: 100,
          })
        ).length,
        2,
      );
      assert.equal((await a.find({ allTrees: true, limit: 100 })).hits.length, N + 2);
      await a.close();
      await b.close();
    } finally {
      await cleanup(one, two, store);
    }
  });

  it("a rebuild's embedder record is written under the write lock, before its refresh", async () => {
    const one = await fixtureRepo();
    const store = await tempDir("store");
    try {
      const index = await openEngine({
        dir: store,
        embedder: new ScriptedEmbedder(),
        source: folderSource(one),
        fields: FIELDS,
        tree: treeKey(one),
      });
      let held = false;
      let rows = -1;
      await index.index({
        before: async (s) => {
          held = tryLock(store, "step") === undefined;
          rows = (await s.query({ limit: 100 })).length;
        },
      });
      assert.equal(held, true, "the lock is this process's while the record is written");
      assert.equal(rows, 0, "before the refresh writes any row");
      tryLock(store, "step")!.release();
      await index.close();
    } finally {
      await cleanup(one, store);
    }
  });
});

describe("rebuild and platform", () => {
  const skip = process.platform === "win32" && "Windows removes no folder with an open file";
  it("rebuilds a deleted store folder with identical results", { skip }, async () => {
    const repo = await fixtureRepo();
    const store = await tempDir("store");
    const { index } = await openIndex(store, repo);
    try {
      const queries = [
        { words: "red lantern" },
        { words: "stone bridge river", where: "state=approved" },
        { words: "crystal" },
        { where: ["kind=photo", "tags=light"] },
        { where: "release!=caves" },
      ];
      const first = [];
      for (const q of queries) first.push((await index.find(q)).hits);
      await rm(store, { recursive: true, force: true });
      const progress: number[] = [];
      const rebuilt = await openEngine({
        dir: store,
        embedder: new ScriptedEmbedder(),
        source: folderSource(repo),
        fields: FIELDS,
        tree: treeKey(repo),
        onProgress: (done) => progress.push(done),
      });
      // The open index and a newly opened one both see the rebuilt store.
      for (const [i, q] of queries.entries()) {
        const r = await (i === 0 ? rebuilt : index).find(q);
        assert.equal(r.fresh, true);
        assert.deepEqual(r.hits, first[i], JSON.stringify(q));
      }
      assert.deepEqual(progress, [N]);
      await rebuilt.close();

      // A table folder that lost its `_versions` is rebuilt too.
      const tables = (await snapshot(store)).filter((l) =>
        /^documents_[^/]*\.lance\/_versions /.test(l),
      );
      assert.equal(tables.length, 1);
      await rm(join(store, tables[0]!.split(" ")[0]!), { recursive: true });
      assert.deepEqual((await index.find(queries[0]!)).hits, first[0]);
    } finally {
      await index.close();
      await cleanup(repo, store);
    }
  });

  it("refuses on darwin-x64 with platform_unsupported, before importing LanceDB", async () => {
    let imported = false;
    await assert.rejects(
      openEngine({
        dir: "/nonexistent",
        embedder: new ScriptedEmbedder(),
        source: folderSource("."),
        fields: FIELDS,
        tree: treeKey("."),
        platform: { platform: "darwin", arch: "x64" },
        importLance: async () => {
          imported = true;
          throw new Error("imported");
        },
      }),
      (e) => e instanceof GroveIndexError && e.code === "platform_unsupported",
    );
    assert.equal(imported, false);
  });
});

describe("two spaces and a transcriber", () => {
  const bytes = (s: string) => new Uint8Array(Buffer.from(s));
  const calls = { embed: 0, transcribe: 0 };
  const counted = <E extends ScriptedEmbedder | ScriptedAudioEmbedder>(e: E): E =>
    new Proxy(e, {
      get(target, name, receiver) {
        const v = Reflect.get(target, name, receiver);
        if (typeof name === "string" && name.startsWith("embed")) {
          return (...args: unknown[]) => {
            calls.embed++;
            return (v as (...a: unknown[]) => unknown).apply(target, args);
          };
        }
        return v;
      },
    });
  const transcriber = new ScriptedTranscriber({ segmentS: 5 });
  const transcribing = {
    id: transcriber.id,
    revision: transcriber.revision,
    paid: false,
    leavesMachine: false,
    transcribe: (audio: AudioInput) => (calls.transcribe++, transcriber.transcribe(audio)),
  };
  const source: Source = {
    list: async () => [
      { id: "talk", uri: "doc://talk", path: "talk.wav", version: "v1", text: "interview" },
    ],
    load: async () => ({
      bytes: bytes("talk"),
      views: [
        {
          view: "a0",
          kind: "audio",
          anchor: { startS: 10, endS: 20 },
          audio: spokenWav("red lantern\nstone bridge"),
        },
        {
          view: "a1",
          kind: "audio",
          anchor: { startS: 20, endS: 30 },
          audio: spokenWav("wooden door"),
        },
        { view: "t0", kind: "text", anchor: { section: ["Intro"] }, text: "A welcome" },
      ],
    }),
  };

  it("embeds each view in the spaces taking it, transcribes audio, and counts work first", async () => {
    const image = counted(new ScriptedEmbedder(768));
    const audio = counted(new ScriptedAudioEmbedder(512));
    const store = new MemoryStore();
    const o = {
      store,
      embedders: [image, audio],
      transcriber: transcribing,
      source,
      fields: {},
      tree: "t",
    };

    const pending = await pendingWork(o);
    assert.deepEqual([calls.embed, calls.transcribe], [0, 0], "counting calls nothing");
    assert.deepEqual(pending.spaces, [
      { space: "scripted", images: 0, texts: 2, audio: 0, video: 0 },
      { space: "scripted-audio", images: 0, texts: 2, audio: 2, video: 0 },
    ]);
    assert.deepEqual([pending.images, pending.texts, pending.audio], [0, 4, 2]);
    assert.equal(pending.audioWindows, 2);
    assert.equal(pending.transcribeS, 20);

    const stats = await refreshTree(o);
    assert.equal(stats.embeddedAudio, 2);
    assert.equal(stats.embeddedImages, 0);
    assert.equal(stats.embeddedTexts, 10, "five texts in each of the two spaces");
    assert.equal(stats.transcribedS, 20);
    assert.equal(calls.transcribe, 1, "one recording");

    // By the view part of each row's key; the document's own text is keyed "#text".
    const rows = new Map(
      (await store.query({ limit: 100 })).map((h) => [
        h.row.key.slice(h.row.key.indexOf("#") + 1),
        h.row,
      ]),
    );
    assert.deepEqual([...rows.keys()].sort(), ["#t0", "#t1", "#t2", "#text", "a0", "a1", "t0"]);
    const spacesOf = (view: string) => Object.keys(rows.get(view)?.vectors ?? {}).sort();
    assert.deepEqual(spacesOf("a0"), ["scripted-audio"]);
    assert.deepEqual(spacesOf("#t1"), ["scripted", "scripted-audio"]);
    assert.deepEqual(spacesOf("#text"), ["scripted", "scripted-audio"]);
    assert.equal(
      rows.get("#text")?.view,
      "a0",
      "the document's text is named after its first view",
    );
    assert.equal(rows.get("#text")?.viewKind, "text");
    assert.equal(rows.get("a0")?.viewKind, "audio");
    assert.equal(rows.get("a0")?.text, "interview");
    assert.deepEqual(rows.get("t0")?.anchor, { section: ["Intro"] });
    assert.equal(rows.get("t0")?.viewKind, "text");
    assert.equal(rows.get("#t0")?.viewKind, "transcript");
    assert.deepEqual(rows.get("#t0")?.anchor, { startS: 10, endS: 15 });
    assert.deepEqual(rows.get("#t1")?.anchor, { startS: 15, endS: 20 });
    assert.deepEqual(rows.get("#t2")?.anchor, { startS: 20, endS: 25 });
    assert.equal(rows.get("#t2")?.text, "wooden door");

    calls.embed = calls.transcribe = 0;
    const again = await refreshTree(o);
    assert.deepEqual([again.written, again.embeddedTexts, again.embeddedAudio], [0, 0, 0]);
    const none = await pendingWork(o);
    assert.deepEqual([none.images, none.texts, none.audio, none.audioWindows], [0, 0, 0, 0]);
    assert.deepEqual([calls.embed, calls.transcribe], [0, 0], "an unchanged version does nothing");
  });

  it("keys the document's text and transcript segments apart from source views of the same name", async () => {
    const store = new MemoryStore();
    const named: Source = {
      list: async () => [
        { id: "book", uri: "doc://book", path: "book.md", version: "v1", text: "summary" },
      ],
      load: async () => ({
        bytes: bytes("book"),
        views: [
          { view: "a0", kind: "audio", anchor: { startS: 0, endS: 10 }, audio: spokenWav("red") },
          { view: "#text", kind: "text", anchor: { section: ["One"] }, text: "chapter one" },
          { view: "#t0", kind: "text", anchor: { section: ["Two"] }, text: "chapter two" },
        ],
      }),
    };
    await refreshTree({
      store,
      embedders: [new ScriptedEmbedder(768), new ScriptedAudioEmbedder(512)],
      transcriber: new ScriptedTranscriber({ segmentS: 5 }),
      source: named,
      fields: {},
      tree: "t",
    });
    const rows = (await store.query({ limit: 100 })).map((h) => h.row);
    assert.equal(new Set(rows.map((r) => r.key)).size, rows.length, "every row keyed apart");
    const one = rows.find(
      (r) => r.view === "#text" && r.viewKind === "text" && r.text !== "summary",
    );
    assert.deepEqual([one?.text, one?.anchor], ["chapter one", { section: ["One"] }]);
    const two = rows.find((r) => r.view === "#t0" && r.viewKind === "text");
    assert.deepEqual([two?.text, two?.anchor], ["chapter two", { section: ["Two"] }]);
    assert.ok(rows.some((r) => r.view === "t0" && r.viewKind === "transcript"));
  });
});
