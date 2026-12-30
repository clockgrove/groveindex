import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { copyBucket, Follower, takeOver } from "../../src/folder-copy.ts";
import { FOLDER_FORMAT_VERSION, FOLLOWING } from "../../src/index-format.ts";
import { COPIED, Ledger } from "../../src/ledger.ts";
import { LOCK_FILES } from "../../src/ledger-lock.ts";
import { openIndex } from "../../src/open-index.ts";
import { ScriptedEmbedder } from "../../src/scripted.ts";
import { partAtStart } from "../../src/take-over.ts";
import { cleanupLast, tempDir } from "../helpers/fixture.ts";

async function folderWithTables(t: TestContext) {
  const dir = await tempDir("folder-ownership");
  cleanupLast(t, dir);
  const index = await openIndex({
    backend: "local",
    dir,
    store: { dir },
    embedder: new ScriptedEmbedder(),
    fields: {},
  });
  try {
    await index.put({ id: "own", markdown: "A document of the folder's own." });
  } finally {
    await index.close();
  }
  for (const name of await readdir(dir))
    if (!name.endsWith(".lance")) await rm(join(dir, name), { recursive: true });
  const contents = async () => {
    const files = new Map<string, Buffer>();
    for (const entry of await readdir(dir, { recursive: true, withFileTypes: true })) {
      if (!entry.isFile() || LOCK_FILES.includes(entry.name)) continue;
      const path = join(entry.parentPath, entry.name);
      files.set(path, await readFile(path));
    }
    return files;
  };

  // If a start attempts a swap, a changed tag ends it as a lost race.
  const layout = createHash("sha256").update(JSON.stringify(COPIED)).digest("hex").slice(0, 16);
  const current = JSON.stringify({
    format: FOLDER_FORMAT_VERSION,
    mark: "other",
    index: "other",
    tables: {},
    ledger: { base: "ledger/x", size: 0, hash: "", grown: 0, changes: 0, layout, chain: "" },
  });
  const writes: string[] = [];
  const bucketTakes = { swaps: false };
  const server = createServer((req, res) => {
    if (req.method === "GET" && req.url?.split("?")[0]?.endsWith("/current"))
      return void res
        .writeHead(200, {
          etag: `"${writes.length}"`,
          "content-length": Buffer.byteLength(current),
        })
        .end(current);
    if (req.method !== "HEAD" && req.method !== "GET") writes.push(req.method!);
    req.resume();
    const swapped = req.method === "PUT" && bucketTakes.swaps;
    res.writeHead(swapped ? 200 : req.method === "PUT" ? 412 : 404, { etag: '"swapped"' }).end();
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server[Symbol.asyncDispose]());
  const { port } = server.address() as AddressInfo;
  const copy = {
    uri: "s3://b/copy",
    options: { endpoint: `http://127.0.0.1:${port}` },
    credentialsEnv: { accessKeyId: "KEY", secretAccessKey: "SECRET" },
    env: { KEY: "test", SECRET: "test" },
  };
  return { dir, copy, contents, writes, bucketTakes };
}

test("all three starts refuse independent tables before replacing anything", async (t) => {
  const { dir, copy, contents, writes } = await folderWithTables(t);
  const bucket = copyBucket(copy);
  t.after(() => bucket.close());
  const code = "store_settings_invalid";
  const other = {
    code,
    message: `The bucket holds another index than the folder ${dir}. Nothing was changed.`,
  };
  const refused = async () => {
    const before = await contents();
    assert.ok(before.size > 0);
    await assert.rejects(
      Follower.start(dir, copy, () => {}),
      { code, message: /holds an index of its own/ },
    );
    await assert.rejects(partAtStart(bucket, dir, false), other);
    await assert.rejects(takeOver(dir, copy), other);
    assert.deepEqual(await contents(), before);
    assert.deepEqual(writes, []);
  };
  await refused();
  new Ledger(dir).close();
  await refused();
});

test("a saved-in-copy start reaches the swap for copied tables without a ledger", async (t) => {
  const { dir, copy, writes } = await folderWithTables(t);
  await writeFile(join(dir, FOLLOWING), "");
  await assert.rejects(takeOver(dir, copy), { code: "conflict" });
  assert.deepEqual(writes, ["PUT"]);
});

test("a start goes on with a folder that an earlier start restored in part", async (t) => {
  const { dir, copy, writes, bucketTakes } = await folderWithTables(t);
  await writeFile(join(dir, FOLLOWING), "");
  bucketTakes.swaps = true;
  // The swap lands, and the bucket then has no ledger to restore.
  await assert.rejects(takeOver(dir, copy));
  await rm(join(dir, FOLLOWING), { force: true });
  assert.ok((await readdir(dir)).some((name) => name.endsWith(".lance")));
  bucketTakes.swaps = false;
  // Also after a start that lost the swap to another server.
  for (let start = 0; start < 2; start++)
    await assert.rejects(takeOver(dir, copy), { code: "conflict" });
  assert.deepEqual(writes, ["PUT", "PUT", "PUT"]);
});
