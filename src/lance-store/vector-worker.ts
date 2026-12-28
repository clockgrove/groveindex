import { constants, getPriority, setPriority } from "node:os";
import { connectFolder } from "../durable.ts";
import { foundNoVectors } from "./compact.ts";
import { indexFor } from "./indexes.ts";

// The parent owns the upkeep lock. Do not continue writing if it dies.
process.once("disconnect", () => process.exit(1));
if (!process.connected) process.exit(1);
async function build(dir: string, name: string, column?: string) {
  // Set priority before loading LanceDB so newly created native threads inherit
  // it. Keep the usual pool sizes so an idle server can train at full speed.
  try {
    const below = constants.priority.PRIORITY_BELOW_NORMAL;
    if (getPriority() < below) setPriority(below);
  } catch {
    // A host can forbid changing priority. The runtime is still separate.
  }
  const lance = await import("@lancedb/lancedb");
  const db = await connectFolder(lance, dir, new lance.Session(0n, 0n));
  try {
    const table = await db.openTable(name);
    try {
      // Flush the start marker before writing. Even a fatal exit during
      // createIndex must never cause the parent to repeat the build.
      await new Promise<void>((resolve, reject) => {
        process.send!(true, (error: Error | null) => (error ? reject(error) : resolve()));
      });
      const startedAt = Date.now();
      const began = performance.now();
      // Between ranges, bring in just the rows outside the indexes. Only the
      // final replacement must discard every previous index entry.
      if (column === "--refresh") {
        try {
          await table.optimize({
            cleanupOlderThan: new Date(0),
            compactionOptions: { targetRowsPerFragment: 1, maxSourceRows: 1 },
          });
          return { startedAt, ms: performance.now() - began };
        } catch (error) {
          // No vector in the new rows. Rebuild without writing a dummy row.
          if (!foundNoVectors(error)) throw error;
          column = undefined;
        }
      }
      const columns = column ? [column] : (await table.listIndices()).map((i) => i.columns[0]!);
      for (const field of columns)
        await table.createIndex(field, { config: indexFor(lance, field), replace: true });
      return { startedAt, ms: performance.now() - began };
    } finally {
      table.close();
    }
  } finally {
    db.close();
  }
}
const [, , dir, name, column] = process.argv;
try {
  process.send!(await build(dir!, name!, column!));
} catch (error) {
  // Preserve Lance's commit conflict for the parent's normal retry path.
  process.send!(error instanceof Error ? error.message : String(error));
}
// The disconnect listener keeps the channel referenced during the build.
process.channel?.unref();
