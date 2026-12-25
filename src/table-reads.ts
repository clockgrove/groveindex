/** What a program has read of a table, kept while the table's newest version is the same. */
import { readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import type { Table } from "@lancedb/lancedb";
import { newestOf, versionOf } from "./lance-files.ts";

/** The most documents kept: a step's, and those of the callers beside it. */
const KEPT = 1000;

/**
 * Says which version `t` reads, asked before a read: what is read then is of that version or a
 * newer one. The number alone would not do: a table that another program drops and makes again can
 * reach the same one. So with `folder` the file of the newest version is told apart too. Nothing
 * when the table has no version, or one that `t` does not see yet: then nothing is kept.
 */
export async function versionRead(t: Table, folder?: string): Promise<string | undefined> {
  if (folder === undefined) return String(await t.version());
  const versions = join(folder, "_versions");
  const names = await readdir(versions).catch(() => []);
  const newest = newestOf(names);
  const file = newest && (await stat(join(versions, newest), { bigint: true }).catch(() => {}));
  if (!file) return undefined;
  const version = await t.version();
  if (BigInt(version) < versionOf(newest)) return undefined;
  return `${version} ${newest} ${file.ino} ${file.mtimeNs} ${file.size}`;
}

/** Values by key, all of one version of a table. A key that the table lacks is known too. */
export class TableReads<T> {
  private version?: string;
  private readonly kept = new Map<string, T | undefined>();

  /** The value of each key, asking `read` for those not known at this version. */
  async get(
    version: string | undefined,
    keys: string[],
    read: (keys: string[]) => Promise<Map<string, T>>,
  ): Promise<Map<string, T>> {
    if (version === undefined) return read(keys);
    if (version !== this.version || this.kept.size + keys.length > KEPT) this.kept.clear();
    this.version = version;
    const known = new Map(
      keys.flatMap((key) => (this.kept.has(key) ? [[key, this.kept.get(key)]] : [])),
    );
    const unknown = keys.filter((key) => !known.has(key));
    if (unknown.length) {
      const found = await read(unknown);
      for (const key of unknown) {
        known.set(key, found.get(key));
        if (this.version === version) this.kept.set(key, found.get(key));
      }
    }
    return new Map([...known].filter((entry): entry is [string, T] => entry[1] !== undefined));
  }
}
