import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { pathToFileURL } from "node:url";
import { GroveIndexError } from "../src/errors.ts";
import type { SearchIndex } from "../src/find.ts";
import { LanceStore } from "../src/lance-store.ts";
import { openStore, storageOptions } from "../src/open-store.ts";
import { ScriptedEmbedder } from "../src/scripted.ts";
import { cleanup, openProject, projectRoot, snapshot, tempDir } from "./helpers/fixture.ts";
import { FIELDS, type SourceState } from "./helpers/source.ts";

const SHARED = (source: string) => source === "pick" || source === "reference";
const LOCAL = (source: string) => !SHARED(source);

describe("a shared remote store (a local folder URI)", () => {
  let root: string;
  let localDir: string;
  let lockDir: string;
  let remoteDir: string;
  let uri: string;
  const open: SearchIndex[] = [];
  const embedder = new ScriptedEmbedder();
  const head1: SourceState = { head: "head-1", clean: true };

  before(async () => {
    root = await projectRoot();
    localDir = await tempDir("local");
    lockDir = await tempDir("remote-lock");
    remoteDir = join(await tempDir("remote"), "remote");
    uri = pathToFileURL(remoteDir).href;
  });
  after(async () => {
    for (const ix of open) ix.close();
    await cleanup(root, localDir, lockDir, remoteDir, join(remoteDir, ".."));
  });

  const local = async (state: SourceState = head1) => {
    const ix = await openProject({ root, dir: localDir, tree: "local", state, include: LOCAL });
    open.push(ix);
    return ix;
  };
  const shared = async (
    state: SourceState = head1,
    o: { tree?: string; readOnly?: boolean } = {},
  ) => {
    const store = await openStore({ uri }, { embedder, fields: FIELDS });
    const ix = await openProject({
      root,
      dir: lockDir,
      tree: o.tree ?? "shared-1",
      state,
      include: SHARED,
      store,
      ...(o.readOnly && { readOnly: true }),
    });
    open.push(ix);
    return ix;
  };

  it("refuses to build from an unclean source and writes nothing", async () => {
    const ix = await shared({ head: "head-1", clean: false });
    await assert.rejects(
      ix.index(),
      (e) => e instanceof GroveIndexError && e.code === "source_unclean",
    );
    await assert.rejects(snapshot(remoteDir), { code: "ENOENT" });
    await assert.rejects(readFile(join(lockDir, "write.lock")), { code: "ENOENT" });
  });

  it("the shared index holds only the documents its source lists while find across both returns every document", async () => {
    await (await shared()).index();
    const l = await local();
    await l.index();

    const remote = await LanceStore.open(remoteDir, { embedders: [embedder], fields: FIELDS });
    const rows = await remote.query({ filter: [], limit: 100 });
    remote.close();
    assert.ok(rows.length > 0);
    assert.deepEqual(new Set(rows.map((h) => h.row.fields.source)), new Set(["pick", "reference"]));
    assert.ok(rows.every((h) => h.row.tree === "shared-1"));
    assert.equal(
      rows.some((h) => h.row.vectors[embedder.id] === undefined),
      false,
    );

    const across = await l.find({ limit: 20 }, { also: [await shared()] });
    assert.deepEqual(
      new Set(across.hits.map((h) => h.fields.source)),
      new Set(["pick", "reference", "candidate", "folder"]),
    );
  });

  it("a rebuild records its embedder, local and shared, under each store's write lock", async () => {
    const locks = {
      [localDir]: join(localDir, "write.lock"),
      [remoteDir]: join(lockDir, "write.lock"),
    };
    const seen: { dir: string; held: boolean }[] = [];
    const original = LanceStore.prototype.recordEmbedders;
    LanceStore.prototype.recordEmbedders = async function (this: LanceStore, records) {
      const lock = locks[this.dir];
      const text = lock ? await readFile(lock, "utf8").catch(() => "") : "";
      seen.push({ dir: this.dir, held: text.trim() === String(process.pid) });
      return original.call(this, records);
    };
    try {
      await (await local()).index({ rebuild: true });
      await (await shared()).index({ rebuild: true });
    } finally {
      LanceStore.prototype.recordEmbedders = original;
    }
    assert.deepEqual(
      seen.map((s) => s.dir).sort(),
      Object.keys(locks).sort(),
      "both stores record their embedder",
    );
    for (const s of seen) assert.equal(s.held, true, `${s.dir}: recorded while the lock is held`);
    for (const lock of Object.values(locks)) {
      await assert.rejects(readFile(lock), { code: "ENOENT" }, "released after");
    }
  });

  it("fuses both stores in one query", async () => {
    const l = await local();
    const r = await l.find({ words: "lantern lamp", limit: 5 }, { also: [await shared()] });
    const got = new Map(r.hits.map((h) => [h.id, h.fields.source]));
    assert.equal(got.get("pick/lantern"), "pick");
    assert.equal(got.get("candidate/lamp"), "candidate");
    assert.equal(r.fresh, true);
    assert.equal(r.builtFrom?.head, "head-1");
    const like = await l.find(
      { like: { id: "pick/bridge" }, limit: 2 },
      { also: [await shared()] },
    );
    assert.equal(like.hits[0]?.id, "pick/bridge");
  });

  it("a reader never writes the remote and reports freshness against builtFrom", async () => {
    const l = await local();
    const query = async (state: SourceState) => {
      const reader = await shared(state, { readOnly: true });
      return { reader, found: await l.find({ words: "lantern", limit: 3 }, { also: [reader] }) };
    };
    const before = await snapshot(remoteDir);

    const same = await query(head1);
    await assert.rejects(
      same.reader.index(),
      (e) => e instanceof GroveIndexError && e.code === "invalid_input",
    );
    assert.equal(same.found.fresh, true);

    const moved = await query({ head: "head-2", clean: true });
    assert.equal(moved.found.fresh, false);
    assert.equal(moved.found.builtFrom?.head, "head-1");
    assert.equal((await moved.reader.status()).fresh, false);

    // A commit that touched nothing the shared index covers keeps it fresh.
    const codeOnly = await query({ head: "head-3", clean: true, changed: false });
    assert.equal(codeOnly.found.fresh, true);
    assert.equal(codeOnly.found.builtFrom?.head, "head-1");
    assert.equal((await codeOnly.reader.status()).fresh, true);
    const touched = await query({ head: "head-3", clean: true, changed: true });
    assert.equal(touched.found.fresh, false);
    assert.equal((await touched.reader.status()).fresh, false);
    assert.deepEqual(await snapshot(remoteDir), before);
  });

  it("names a missing credential variable, never a value", async () => {
    await assert.rejects(
      openStore(
        {
          uri: "s3://bucket/search",
          options: { region: "r" },
          credentialsEnv: { accessKeyId: "STORE_KEY", secretAccessKey: "STORE_SECRET" },
          env: { STORE_SECRET: "super-secret-value" },
        },
        { embedder, fields: FIELDS },
      ),
      (e) =>
        e instanceof GroveIndexError &&
        e.code === "store_settings_invalid" &&
        e.message.includes("STORE_KEY") &&
        !e.message.includes("super-secret-value") &&
        e.hint === "Set the variables credentialsEnv names.",
    );
  });

  it("hands each scheme's named credentials to Lance under that scheme's keys, and only those", () => {
    const env = {
      K: "k",
      S: "s",
      T: "t",
      G: "{json}",
      N: "acct",
      A: "key",
      AWS_ACCESS_KEY_ID: "no",
    };
    const store = (uri: string, credentialsEnv?: Record<string, string>) => ({
      uri,
      options: { region: "auto" },
      credentialsEnv: credentialsEnv ?? {},
    });
    assert.deepEqual(
      storageOptions(
        store("s3://b/p", { accessKeyId: "K", secretAccessKey: "S", sessionToken: "T" }),
        env,
      ),
      {
        region: "auto",
        aws_access_key_id: "k",
        aws_secret_access_key: "s",
        aws_session_token: "t",
      },
    );
    assert.deepEqual(storageOptions(store("gs://b/p", { serviceAccountKey: "G" }), env), {
      region: "auto",
      google_service_account_key: "{json}",
    });
    assert.deepEqual(
      storageOptions(store("az://b/p", { accountName: "N", accountKey: "A" }), env),
      {
        region: "auto",
        azure_storage_account_name: "acct",
        azure_storage_account_key: "key",
      },
    );
    for (const s of [
      store("s3://b/p"),
      store("gs://b/p", { accessKeyId: "K", secretAccessKey: "S" }),
      store("az://b/p", { accountName: "N" }),
    ]) {
      assert.throws(
        () => storageOptions(s, env),
        (e) =>
          e instanceof GroveIndexError &&
          e.code === "store_settings_invalid" &&
          /never opened without explicit credentials/.test(e.message),
      );
    }
    assert.throws(
      () => storageOptions(store("ftp://b/p"), env),
      (e) => e instanceof GroveIndexError && e.code === "store_settings_invalid",
    );
  });

  it("refuses to open a remote store with no credentials named", async () => {
    await assert.rejects(
      openStore({ uri: "gs://bucket/search" }, { embedder, fields: FIELDS }),
      (e) => e instanceof GroveIndexError && e.code === "store_settings_invalid",
    );
  });

  it("another tree in one shared store shares nothing", async () => {
    const other = await shared(
      { head: "other-1", clean: true },
      { tree: "shared-2", readOnly: true },
    );
    const l = await local();
    const r = await l.find({ words: "lantern", limit: 5 }, { also: [other] });
    assert.equal(r.stores[1]?.builtFrom, null, "the other tree sees no shared build");
    assert.ok(r.hits.every((h) => h.fields.source !== "pick" && h.fields.source !== "reference"));
    assert.equal((await other.status()).builtFrom, null);
    assert.equal((await other.store.sources("shared-2")).length, 0);
  });

  it("a rebuild of one tree leaves the other trees of the shared store as they were", async () => {
    const a = await shared(head1, { tree: "tree-a" });
    const b = await shared(head1, { tree: "tree-b" });
    await a.index();
    await b.index();
    const rowsOf = async (tree: string) =>
      (await a.store.query({ filter: [{ field: "tree", op: "=", value: tree }], limit: 100 }))
        .length;
    const aRows = await rowsOf("tree-a");
    assert.ok(aRows > 0);
    await b.index({ rebuild: true });
    assert.equal(await rowsOf("tree-a"), aRows, "tree A keeps its rows");
    assert.equal((await a.status()).builtFrom?.head, "head-1");
    assert.equal((await a.store.sources("tree-a")).length, (await a.status()).files);
    assert.equal(await rowsOf("tree-b"), aRows, "tree B is built again");
  });

  it("an index at a new head records it even when no document changed", async () => {
    const w1 = await shared(head1, { tree: "tree-head" });
    await w1.index();
    const head2: SourceState = { head: "head-2", clean: true };
    const w2 = await shared(head2, { tree: "tree-head" });
    const stats = await w2.index();
    assert.equal(stats.written + stats.removed, 0, "nothing the source lists changed");
    assert.equal((await w2.status()).builtFrom?.head, "head-2");
    const reader = await shared(head2, { tree: "tree-head", readOnly: true });
    assert.equal((await reader.status()).fresh, true);
  });
});
