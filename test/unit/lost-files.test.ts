/** The ways a table could lose files that a save had written, each closed. */
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import fs, { writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { PNG } from "pngjs";
import { cacheKey, type Embedder } from "../../src/embedder.ts";
import { LanceStore } from "../../src/lance-store.ts";
import { tryLock } from "../../src/ledger-lock.ts";
import { LocalIndex } from "../../src/local.ts";
import { ScriptedEmbedder } from "../../src/scripted.ts";
import { sha256Hex } from "../../src/source.ts";
import type { JobRecord } from "../../src/store.ts";
import { cleanupLast, tempDir } from "../helpers/fixture.ts";

const timeout = 120_000;
const note = (id: string) => ({ id, markdown: `${id} is a note about a lantern` });

async function open(t: TestContext, embedder: Embedder) {
  const dir = await tempDir("lost-files");
  cleanupLast(t, dir);
  const store = await LanceStore.open(dir, {
    embedders: [embedder],
    fields: {},
    lockTimeoutMs: 10_000,
  });
  const index = await LocalIndex.open({ store, embedder, fields: {}, dir });
  t.after(() => index.close());
  return { dir, store, index };
}

const idsOf = async (index: LocalIndex) =>
  (await index.list({})).documents.map(({ id }) => id).sort();

/** The scripted embedder, with pictures sent as jobs. */
function withJobs(on: { submit?: () => void; poll?: () => Promise<void> }): Embedder {
  const scripted = new ScriptedEmbedder();
  const media = new Map<string, Uint8Array>();
  return {
    id: "jobs",
    revision: "1",
    dimension: scripted.dimension,
    inputs: ["image", "text"],
    embedTexts: (texts) => scripted.embedTexts(texts),
    jobs: {
      inputs: ["image"],
      pollIntervalMs: 0,
      timeoutMs: timeout,
      submit: async (_kind, bytes) => {
        on.submit?.();
        const job = `job${media.size}`;
        media.set(job, bytes);
        return job;
      },
      poll: async (job) => {
        await on.poll?.();
        const [vector] = await scripted.embedImages([media.get(job)!]);
        return { status: "ready", segments: [{ vector: vector! }] };
      },
    },
  };
}

/** Resolves once an erasure of this store has found the step lock taken. */
function waits(t: TestContext, store: LanceStore) {
  const { promise, resolve } = Promise.withResolvers<void>();
  const tryHold = store.tryHold.bind(store);
  t.mock.method(store, "tryHold", async () => {
    const free = await tryHold();
    if (!free) resolve();
    return free;
  });
  return promise;
}

const picture = (id: string) => ({
  id,
  bytes: PNG.sync.write(new PNG({ width: 1, height: 1 })).toString("base64"),
  mediaType: "image/png",
});

test("an erasure's last step deletes no file of a save that began after its rewrite", {
  timeout,
}, async (t) => {
  const { dir, store, index } = await open(t, new ScriptedEmbedder());
  await index.put([note("kept"), note("removed")]);
  await index.remove("removed");
  await store.idle();
  const file = join(dir, `${store.documentsTable}.lance`, "data", "uncommitted.lance");
  const [written, go] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
  const commit = store.stamped.bind(store);
  const held = t.mock.method(store, "stamped", async (...args: Parameters<typeof commit>) => {
    held.mock.restore();
    await writeFile(file, "rows");
    written.resolve();
    await go.promise;
    return commit(...args);
  });
  // The files are written again by now, and only the deletion of the old ones is left.
  // biome-ignore lint/suspicious/noExplicitAny: `prune` is protected.
  const inner = store as any;
  const prune = inner.prune.bind(store);
  let saving: Promise<unknown> | undefined;
  let waiting: Promise<void> | undefined;
  const began = Promise.withResolvers<void>();
  const last = t.mock.method(inner, "prune", async (...args: unknown[]) => {
    last.mock.restore();
    saving = index.put(note("saved"));
    await written.promise;
    waiting = waits(t, store);
    began.resolve();
    return prune(...args);
  });
  const erasing = store.erase({ now: true });
  await began.promise;
  // The erasure is over, or it waits for the lock that the save holds.
  await Promise.race([erasing, waiting]);
  const left = existsSync(file);
  go.resolve();
  await saving;
  await erasing;
  assert.equal(left, true, "the erasure deleted the file");
  assert.deepEqual(await idsOf(index), ["kept", "saved"]);
});

test("an erasure deletes no file of a settled job's vectors before their commit", {
  timeout,
}, async (t) => {
  const { dir, store, index } = await open(t, withJobs({}));
  await index.put([note("kept"), note("removed")]);
  await index.remove("removed");
  await store.idle();
  // The write of the job's vectors, whose file is there and named by no version yet.
  const file = join(dir, "vectors.lance", "data", "uncommitted.lance");
  const cache = store.cacheVectors.bind(store);
  let left: boolean | undefined;
  const written = t.mock.method(
    store,
    "cacheVectors",
    async (...args: Parameters<typeof cache>) => {
      written.mock.restore();
      await writeFile(file, "vectors");
      // The erasure is over, or it waits for the lock that this write holds.
      const waiting = waits(t, store);
      erasing = store.erase({ now: true });
      await Promise.race([erasing, waiting]);
      left = existsSync(file);
      await cache(...args);
    },
  );
  let erasing: Promise<unknown> | undefined;
  await index.put(picture("pictured"));
  await erasing;
  assert.equal(left, true, "the erasure deleted the file");
  assert.deepEqual(await idsOf(index), ["kept", "pictured"]);
});

test("a job's id is recorded while another program holds the step lock", {
  timeout,
}, async (t) => {
  let held: ReturnType<typeof tryLock>;
  const recorded: JobRecord[][] = [];
  const sent = picture("pictured");
  const sha256 = sha256Hex(Buffer.from(sent.bytes, "base64"));
  const embedder = withJobs({
    submit: () => {
      held = tryLock(dir, "step");
      assert.ok(held);
    },
    // A restart now finds the job by this record, and does not send it again.
    poll: async () => {
      recorded.push(await store.jobs(cacheKey("default", embedder), [{ sha256, view: "" }]));
      held!.release();
    },
  });
  const { dir, store, index } = await open(t, embedder);
  await index.put(sent);
  assert.deepEqual(recorded, [[{ sha256, view: "", job: "job0" }]]);
  assert.deepEqual(await idsOf(index), ["pictured"]);
});

test("a table whose folder cannot be listed for a moment is not made anew", {
  timeout,
}, async (t) => {
  const { dir, store, index } = await open(t, new ScriptedEmbedder());
  await index.put([note("a"), note("b")]);
  await store.idle();
  const table = join(dir, "vectors.lance");
  const before = (await fs.readdir(join(table, "data"))).sort();
  assert.ok(before.length);
  const readdir = fs.readdir;
  const listing = t.mock.method(fs, "readdir", (async (path, ...rest: []) => {
    if (String(path) === join(table, "_versions"))
      throw Object.assign(new Error("EMFILE: too many open files"), { code: "EMFILE" });
    return readdir(path, ...rest);
  }) as typeof readdir);
  syncBuiltinESMExports();
  try {
    await assert.rejects(index.put(note("c")));
  } finally {
    listing.mock.restore();
    syncBuiltinESMExports();
  }
  assert.deepEqual((await fs.readdir(join(table, "data"))).sort(), before);
  await index.put(note("c"));
  assert.deepEqual(await idsOf(index), ["a", "b", "c"]);
});
