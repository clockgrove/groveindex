/** What a program has read of a table, kept while the table's newest version is the same. */
import { readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { newestOf } from "./lance-files.ts";

/** The most documents kept: a step's, and those of the callers beside it. */
const KEPT = 1000;

/**
 * Says which version of the table in `folder` is the newest, by the file that holds it: a commit
 * adds one, and a table that was dropped and made again has another. Nothing where there is no
 * version, and then nothing is kept.
 */
export async function versionIn(folder: string): Promise<string | undefined> {
  const versions = join(folder, "_versions");
  try {
    const newest = newestOf(await readdir(versions));
    if (!newest) return undefined;
    const { ino, mtimeNs, size } = await stat(join(versions, newest), { bigint: true });
    return `${newest} ${ino} ${mtimeNs} ${size}`;
  } catch {
    return undefined;
  }
}

/** Values by key, all of one version of a table. A key that the table lacks is known too. */
export class TableReads<T> {
  private version?: string;
  private readonly kept = new Map<string, T | undefined>();

  /**
   * The value of each key, asking `read` for those not known at this version. `version` was looked
   * up before this call, so what `read` finds is of that version or a newer one.
   */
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
