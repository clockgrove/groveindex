import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { test, type TestContext } from "node:test";
import { promisify } from "node:util";
import { connect } from "@lancedb/lancedb";
import pkg from "../package.json" with { type: "json" };
import { FOLDER_FORMAT_VERSION } from "../src/index-format.ts";
import type { IndexStatus } from "../src/contract/status.ts";
import { GroveIndexError } from "../src/errors.ts";
import { LanceStore } from "../src/lance-store.ts";
import { LocalIndex } from "../src/local.ts";
import { ScriptedEmbedder } from "../src/scripted.ts";
import { startServer } from "../src/server.ts";
import type { Store } from "../src/store.ts";
import { bearer, keys } from "./helpers/access.ts";
import { cleanup, snapshot, tempDir } from "./helpers/fixture.ts";

async function fixture(t: TestContext, adapt?: (store: LanceStore) => LanceStore) {
  const dir = await tempDir("format");
  const embedder = new ScriptedEmbedder();
  const store = adapt?.(await LanceStore.open(dir, { embedders: [embedder], fields: {} }));
  const index = await LocalIndex.open({ dir, embedder, fields: {}, ...(store && { store }) });
  const server = await startServer({ indexes: [index], keys, host: "127.0.0.1", port: 0 });
  t.after(async () => {
    await server.close();
    await index.close();
    await cleanup(dir);
  });
  const post = (op: string, body: object = {}) =>
    fetch(`${server.url}/v1/collections/default/${op}`, {
      method: "POST",
      headers: { authorization: `Bearer ${bearer}` },
      body: JSON.stringify(body),
    });
  return { dir, index, post };
}

test("library, HTTP and CLI status report the stored format and writer versions", async (t) => {
  const { dir, index, post } = await fixture(t);
  assert.equal((await index.status()).format, undefined);
  await index.put({ id: "note", markdown: "green lantern" });
  const expected = {
    formatVersion: FOLDER_FORMAT_VERSION,
    groveIndexVersion: pkg.version,
    lanceVersion: pkg.dependencies["@lancedb/lancedb"],
  };
  assert.deepEqual((await index.status()).format, expected);
  const response = await post("status");
  assert.equal(response.status, 200);
  assert.deepEqual(((await response.json()) as IndexStatus).format, expected);
  const { stdout } = await promisify(execFile)(
    process.execPath,
    ["src/cli.ts", "status", "--folder", dir, "--index", dir, "--embedder", "scripted"],
    { env: { ...process.env, XDG_CACHE_HOME: dir } },
  );
  for (const [name, value] of Object.entries(expected)) {
    assert.ok(stdout.split(/\r?\n/).includes(`${name}: ${value}`), stdout);
  }
});

test("status includes the first writer when a put commits during engine status", async (t) => {
  const { index } = await fixture(t);
  const builtFrom = LanceStore.prototype.builtFrom;
  t.mock.method(
    LanceStore.prototype,
    "builtFrom",
    async function (this: LanceStore, tree: string) {
      await index.put({ id: "note", markdown: "green lantern" });
      return builtFrom.call(this, tree);
    },
    { times: 1 },
  );
  const status = await index.status();
  assert.equal(status.documents, 1);
  assert.deepEqual(status.format, {
    formatVersion: FOLDER_FORMAT_VERSION,
    groveIndexVersion: pkg.version,
    lanceVersion: pkg.dependencies["@lancedb/lancedb"],
  });
});

test("Store requires format for local status and served reads and writes", async (t) => {
  const required: Omit<Store, "format"> extends Store ? false : true = true;
  assert.equal(required, true);
  const { dir, index, post } = await fixture(
    t,
    (store) =>
      new Proxy(store, {
        get(target, key) {
          return key === "format" ? undefined : Reflect.get(target, key);
        },
      }),
  );
  await index.put({ id: "note", markdown: "green lantern" });
  const before = await snapshot(dir);
  await assert.rejects(
    index.status(),
    (error) => error instanceof GroveIndexError && error.code === "index_format_unsupported",
  );
  for (const [op, body] of [
    ["describe", {}],
    ["put", { documents: { id: "new", markdown: "red lamp" } }],
  ] as const) {
    const response = await post(op, body);
    assert.equal(response.status, 409, op);
    assert.equal(
      ((await response.json()) as { error: { code: string } }).error.code,
      "index_format_unsupported",
      op,
    );
  }
  assert.deepEqual(await snapshot(dir), before);

  const db = await connect(dir);
  try {
    await db.dropTable("index_format");
  } finally {
    db.close();
  }
  const response = await post("describe");
  assert.equal(response.status, 409);
  assert.equal(
    ((await response.json()) as { error: { code: string } }).error.code,
    "index_format_unsupported",
  );
});

for (const state of ["newer", "missing"]) {
  test(`HTTP rejects reads and writes without changing an index with a ${state} format record`, async (t) => {
    const { dir, index, post } = await fixture(t);
    await index.put({ id: "note", markdown: "green lantern" });
    // The upkeep after the put would look for damage once the record is gone, and take a lock.
    await index.lanceStore!.idle();
    const db = await connect(dir);
    try {
      if (state === "newer") {
        const table = await db.openTable("index_format");
        await table.update({ values: { formatVersion: FOLDER_FORMAT_VERSION + 1 } });
        table.close();
      } else {
        await db.dropTable("index_format");
      }
    } finally {
      db.close();
    }
    const before = await snapshot(dir);
    for (const [op, body] of [
      ["describe", {}],
      ["status", {}],
      ["find", { words: "green" }],
      ["put", { documents: { id: "new", markdown: "red lamp" } }],
    ] as const) {
      const response = await post(op, body);
      assert.equal(response.status, 409, op);
      assert.equal(
        ((await response.json()) as { error: { code: string } }).error.code,
        "index_format_unsupported",
        op,
      );
    }
    assert.deepEqual(await snapshot(dir), before);
  });
}
