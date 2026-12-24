// Hand-run with node scripts/measure-commit.ts: it measures commits to a folder under the system's
// temporary one.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import * as lancedb from "@lancedb/lancedb";
import { connectFolder } from "../src/durable.ts";

const { connect } = lancedb;
const DIMENSION = 768;

test("measure one-row commits to a folder", { timeout: 900_000 }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), "measure-commit-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const row = (id: number) => ({
    key: String(id),
    text: `Document ${id}`,
    vector: Array.from({ length: DIMENSION }, (_, i) => Math.sin(id * 31 + i)),
  });
  const tables = await Promise.all(
    [
      { label: "as LanceDB does by itself", db: await connect(join(root, "plain")) },
      { label: "synced to the disk", db: await connectFolder(lancedb, join(root, "synced")) },
    ].map(async (kind) => ({
      ...kind,
      ms: [] as number[],
      table: await kind.db.createTable("documents", [row(0)]),
    })),
  );
  // In turn, so that whatever else the machine does weighs on both.
  for (let id = 1; id <= 100; id++)
    for (const { table, ms } of tables) {
      const start = performance.now();
      await table
        .mergeInsert("key")
        .whenMatchedUpdateAll()
        .whenNotMatchedInsertAll()
        .execute([row(id)]);
      ms.push(performance.now() - start);
    }
  for (const { label, db, table, ms } of tables) {
    ms.sort((a, b) => a - b);
    t.diagnostic(
      `${label}: median ${ms[50]!.toFixed(1)} ms, 95th percentile ${ms[95]!.toFixed(1)} ms`,
    );
    table.close();
    db.close();
  }
});
