import assert from "node:assert/strict";
import { test } from "node:test";
import { GroveIndexClient } from "../src/client.ts";
import { mergeFiles } from "../src/lance-store/compact.ts";
import { partRecord } from "../src/lance-store/rows.ts";
import { LocalIndex } from "../src/local.ts";
import { ScriptedEmbedder } from "../src/scripted.ts";
import { startServer } from "../src/server.ts";
import { bearer, keys } from "./helpers/access.ts";
import { cleanupLast, tempDir } from "./helpers/fixture.ts";
import { until, within } from "./helpers/until.ts";

test("sequential patches finish during a documents vector build which commits under load", {
  timeout: 120_000,
}, async (t) => {
  // Constrain the runtime before loading LanceDB in this test process. A
  // machine with spare workers can hide contention with the native build.
  process.env.TOKIO_WORKER_THREADS = "1";
  process.env.LANCE_CPU_THREADS = "1";
  process.env.RAYON_NUM_THREADS = "1";
  const dir = await tempDir("patch-index");
  cleanupLast(t, dir);
  const index = await LocalIndex.open({
    dir,
    fields: { size: "number" },
    embedder: new ScriptedEmbedder(),
  });
  const store = index.lanceStore!;
  const lines: string[] = [];
  const server = await startServer({ indexes: [index], keys, log: (line) => lines.push(line) });
  t.after(async () => {
    await server.close();
    await index.close();
  });
  const client = new GroveIndexClient({ url: server.url, key: bearer, retries: 0 });
  const ids = ["a", "b", "c"];
  await index.put(ids.map((id) => ({ id, markdown: "A blue lantern " + id, fields: { size: 0 } })));
  await store.idle();
  await store.optimize();
  const { rowsName, spaces } = store.layout;
  const { id, column, dimension } = spaces[0]!;
  const table = (await store["table"](rowsName, "read"))!;

  // Fill a separate collection on this table. Bring the scalar indexes up to
  // date first, so the patch isn't paying for a scan of all the bulk rows.
  let seed = 42;
  const add = async (from: number, count: number) => {
    const rows = Array.from({ length: count }, (_, i) => {
      const key = String(from + i);
      const vector = Float32Array.from(
        { length: dimension },
        () => (seed = (Math.imul(1664525, seed) + 1013904223) | 0) / 2 ** 31,
      );
      return partRecord(
        {
          tree: "bulk",
          key,
          id: key,
          path: key,
          sha256: key,
          uri: key,
          view: "",
          viewKind: "text",
          fields: {},
          vectors: { [id]: vector },
        },
        store.layout,
      );
    });
    await table.add(await store["wholeRows"](table, rows));
  };
  for (let i = 0; i < 40000; i += 2000) await add(i, 2000);
  await mergeFiles(table, 0);
  await add(40000, 600);
  const vector = async () =>
    (await table.listIndices()).find((index) => index.columns.includes(column));
  assert.equal(await vector(), undefined);
  const saves: { from: number; to: number }[] = [];
  store.upkeepSoon();
  await until(async () => {
    const from = Date.now();
    const { patched } = await client.patch(ids, { size: saves.length + 1 });
    saves.push({ from, to: Date.now() });
    assert.equal(patched, ids.length);
    return !!(await vector());
  });
  await within(store.idle(), "upkeep");
  const stats = await table.indexStats((await vector())!.name);
  assert.ok(stats && stats.numIndexedRows >= 40000);
  // Only count whole HTTP round trips inside the native call. Process launch,
  // the subsequent merge and retries of a failed build don't count.
  const build = lines
    .map((line) => JSON.parse(line))
    .filter((line) => line.event === "upkeep")
    .flatMap((line) => line.work)
    .find(
      (piece) =>
        piece.kind === "indexes" &&
        piece.table === rowsName &&
        piece.column === column &&
        !piece.failed,
    );
  assert.ok(build, "the server logged a successful vector build");
  const during = saves.filter(
    ({ from, to }) => from >= build.startedAt && to <= build.startedAt + build.latencyMs,
  );
  const longest = Math.max(...saves.map(({ from, to }) => to - from));
  t.diagnostic(
    `${during.length} confirmations in ${build.latencyMs} ms of indexing, longest patch ${longest} ms`,
  );
  assert.ok(during.length >= 3, JSON.stringify({ build, saves }));
  const { hits } = await client.find({ filter: [{ field: "size", op: "=", value: saves.length }] });
  assert.deepEqual(hits.map((hit) => hit.id).sort(), ids);
});
