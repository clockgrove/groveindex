import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { test, type TestContext } from "node:test";
import { promisify } from "node:util";
import { connect } from "@lancedb/lancedb";
import pkg from "../package.json" with { type: "json" };
import type { IndexStatus } from "../src/contract.ts";
import { LocalIndex } from "../src/local.ts";
import { ScriptedEmbedder } from "../src/scripted.ts";
import { startServer } from "../src/server.ts";
import { cleanup, snapshot, tempDir } from "./helpers/fixture.ts";

async function fixture(t: TestContext) {
  const dir = await tempDir("format");
  const index = await LocalIndex.open({ dir, embedder: new ScriptedEmbedder(), fields: {} });
  const key = "format-test";
  const server = await startServer({ indexes: [index], key, host: "127.0.0.1", port: 0 });
  t.after(async () => {
    await server.close();
    index.close();
    await cleanup(dir);
  });
  const post = (op: string, body: object = {}) =>
    fetch(`${server.url}/v1/indexes/default/${op}`, {
      method: "POST",
      headers: { authorization: `Bearer ${key}` },
      body: JSON.stringify(body),
    });
  return { dir, index, post };
}

test("library, HTTP and CLI status report the stored format and writer versions", async (t) => {
  const { dir, index, post } = await fixture(t);
  assert.equal((await index.status()).format, undefined);
  await index.put({ id: "note", markdown: "green lantern" });
  const expected = {
    formatVersion: 1,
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

for (const state of ["newer", "missing"]) {
  test(`HTTP rejects reads and writes without changing an index with a ${state} format record`, async (t) => {
    const { dir, index, post } = await fixture(t);
    await index.put({ id: "note", markdown: "green lantern" });
    const db = await connect(dir);
    try {
      if (state === "newer") {
        const table = await db.openTable("index_format");
        await table.update({ values: { formatVersion: 2 } });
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
