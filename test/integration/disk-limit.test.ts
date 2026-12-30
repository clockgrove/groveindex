import assert from "node:assert/strict";
import { chmod, link, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { GroveIndexClient } from "../../src/client.ts";
import { folderBytes } from "../../src/durable.ts";
import type { GroveIndexError } from "../../src/errors.ts";
import { LanceStore } from "../../src/lance-store.ts";
import { openIndex } from "../../src/open-index.ts";
import { ScriptedEmbedder } from "../../src/scripted.ts";
import { Tenant } from "../../src/tenant.ts";
import { bearer, configFile } from "../helpers/access.ts";
import { cleanupLast, tempDir } from "../helpers/fixture.ts";
import { serveEnv } from "../helpers/serve.ts";
import { until } from "../helpers/until.ts";

const MIB = 2 ** 20;

test("a server's index folder stays within its disk limit: saves are refused, searches and removals go on", {
  timeout: 120_000,
}, async (t) => {
  const dir = await tempDir("disk-limit");
  cleanupLast(t, dir);
  const env = {
    GROVEINDEX_CONFIG: await configFile(),
    GROVEINDEX_INDEX: dir,
    GROVEINDEX_EMBEDDER: "scripted",
    GROVEINDEX_PORT: "0",
  };
  const limit = 8 * MIB;
  const server = await serveEnv(t, { ...env, GROVEINDEX_DISK_LIMIT: String(limit) });
  const client = new GroveIndexClient({ url: server.url, key: bearer, retries: 0 });
  const note = (i: number) => ({
    id: `note-${i}`,
    markdown: `note ${i} about a lantern ${`${i} `.repeat(100_000)}`,
  });
  let refused: GroveIndexError | undefined;
  let saved = 0;
  for (; !refused && saved < 50; saved++)
    await client.put(note(saved)).catch((error) => {
      refused = error;
      saved--;
    });
  assert.equal(refused?.code, "disk_full");
  assert.match(refused!.message, /disk limit/);
  const { limitBytes, freeBytes, neededBytes } = refused!.details as Record<string, number>;
  assert.equal(limitBytes, limit);
  assert.ok(freeBytes! < neededBytes!);
  assert.ok(saved > 0 && (await folderBytes(dir)) <= limit);
  const found = async (by: GroveIndexClient) =>
    (await by.find({ words: "lantern", limit: 100 })).hits.length;
  assert.equal(await found(client), saved);
  assert.equal((await client.remove(["note-0"])).removed, 1);
  assert.equal(await found(client), saved - 1);
  server.child.kill("SIGTERM");
  await server.closed;

  // By default the folder may take what the disk has.
  const next = await serveEnv(t, env);
  const free = new GroveIndexClient({ url: next.url, key: bearer, retries: 0 });
  await free.put(note(saved));
  assert.equal(await found(free), saved);
});

test("a disk limit is a positive whole number of bytes", async (t) => {
  const dir = await tempDir("disk-limit");
  cleanupLast(t, dir);
  for (const diskLimit of [0, -1, 1.5, Number.NaN])
    await assert.rejects(
      openIndex({
        backend: "local",
        dir,
        store: { dir, diskLimit },
        embedder: new ScriptedEmbedder(),
        fields: {},
      }),
      { code: "invalid_input" },
    );
});

test("a file with two names in a folder counts once", async (t) => {
  const dir = await tempDir("disk-limit");
  cleanupLast(t, dir);
  await mkdir(join(dir, "publishing"));
  await writeFile(join(dir, "a"), Buffer.alloc(1000));
  await writeFile(join(dir, "b"), Buffer.alloc(10));
  await link(join(dir, "a"), join(dir, "publishing", "a"));
  assert.equal(await folderBytes(dir), 1010);
});

/** A store on a folder of the test's own that may take this much. */
async function limited(t: TestContext, diskLimit: number) {
  const dir = await tempDir("disk-limit");
  cleanupLast(t, dir);
  const embedders = [new ScriptedEmbedder()];
  const store = await LanceStore.open(dir, { embedders, fields: {}, diskLimit });
  t.after(() => store.close());
  return { dir, store };
}

test("the limit refuses saves alone: no download, and no server that is to take the index over", async (t) => {
  const { store } = await limited(t, 1);
  await assert.rejects(store.room(1), { code: "disk_full" });
  await store.room(1, false);
  assert.equal(await store.hasRoom(), true);
});

test("the limit refuses no change of embedders, forth or back", { timeout: 120_000 }, async (t) => {
  const dir = await tempDir("disk-limit");
  cleanupLast(t, dir);
  const embedder = (id: string) => Object.assign(new ScriptedEmbedder(8), { id }) as never;
  const open = (diskLimit?: number) =>
    Tenant.open({
      store: { dir, ...(diskLimit && { diskLimit }) },
      models: join(dir, "models"),
      embedder: embedder("old"),
      nextEmbedder: embedder("next"),
    });
  const roomy = await open();
  const put = (tenant: Tenant, id: string) =>
    tenant.served(tenant.indexes.get("default")!).put({ id, markdown: `${id} is a note` });
  await put(roomy, "a");
  await roomy.close();
  const tenant = await open(1000);
  t.after(() => tenant.close());
  tenant.begin();
  await assert.rejects(put(tenant, "b"), { code: "disk_full" });
  const { disk } = await tenant.reindex();
  assert.ok(disk.freeBytes > disk.neededBytes);
  const recorded = async () => (await tenant.indexes.get("default")!.status()).recordedEmbedder?.id;
  for (const [action, to] of [
    ["start", "next"],
    ["back", "old"],
  ] as const) {
    await tenant.controlReindex(action);
    await until(async () => (await tenant.reindex()).state === "switched");
    assert.equal(await recorded(), to);
    await assert.rejects(put(tenant, "b"), { code: "disk_full" });
  }
});

test("a folder that cannot be measured takes no save under a limit", {
  skip:
    (process.platform === "win32" || process.getuid?.() === 0) &&
    "needs a folder that this process may not read",
}, async (t) => {
  const { dir, store } = await limited(t, 21 * MIB);
  await store.room(1);
  // A disk's own folder at its root, which only root reads, holds nothing of the index.
  await mkdir(join(dir, "lost+found"), { mode: 0 });
  await store.room(1);
  const closed = join(dir, "parts", "closed");
  await mkdir(closed, { recursive: true });
  await writeFile(join(closed, "a"), Buffer.alloc(MIB));
  await chmod(closed, 0);
  try {
    await assert.rejects(folderBytes(dir), { code: "EACCES" });
    await assert.rejects(store.room(1), { code: "EACCES" });
  } finally {
    await chmod(closed, 0o700);
    await chmod(join(dir, "lost+found"), 0o700);
  }
  assert.equal(await folderBytes(join(dir, "none")), 0);
});
