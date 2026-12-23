import { type IngestFiles, itemName } from "./ingest-files.ts";
import type { LanceStore } from "./lance-store.ts";
import { sha256Hex } from "./source.ts";

export const inputName = (collection: string, sha256: string) =>
  `inputs/${sha256Hex(collection)}/${sha256}`;

/**
 * Deletes the queue's files from before `cutoff` that no open item needs: documents as they were
 * submitted, results waiting for the writer and the vectors of finished spans. Returns whether any
 * is left that was there at `removedAt`.
 */
export async function sweepIngest(
  store: LanceStore,
  files: IngestFiles,
  cutoff: number,
  removedAt: number,
): Promise<boolean> {
  const rows = await store.ingestRows({
    states: ["queued", "converting", "embedded"],
  });
  const inputs = new Set<string>();
  const staged = new Set<string>();
  let since = Number.POSITIVE_INFINITY;
  for (const row of rows) {
    const { input } = JSON.parse((row.details as string | null) ?? "{}") as {
      input?: { payload?: string };
    };
    if (input?.payload) inputs.add(inputName(row.collection as string, input.payload));
    staged.add(itemName(String(row.sequence)));
    since = Math.min(since, row.createdAt as number);
  }
  let clear = true;
  for await (const { name, at } of files.list()) {
    const [kind, owner] = name.split("/");
    const needed =
      kind === "inputs"
        ? inputs.has(name)
        : kind === "staging"
          ? staged.has(owner!)
          : // A span's file is not named after its document, so it waits for every item before it.
            at >= since;
    if (!needed && at < cutoff) await files.drop(name);
    else if (kind === "spans" && at <= removedAt) clear = false;
  }
  return clear;
}
