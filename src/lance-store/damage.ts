/** Finds damaged tables and drops them. */
import { isDeepStrictEqual } from "node:util";
import { syncFolders } from "../durable.ts";
import { lock } from "../ledger-lock.ts";
import { finishChanges } from "../deadline.ts";
import { readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { GroveIndexError, isDamage, REBUILD } from "../errors.ts";
import { lacksFile, namesIn, newest } from "../lance-files.ts";
import { FORMAT_TABLE } from "../index-format.ts";
import { present } from "./rows.ts";
import { DROPPING, HAS } from "./layout.ts";
import { LanceReset } from "./reset.ts";

export abstract class LanceDamage extends LanceReset {
  /**
   * Drops the tables with a file that is missing or unreadable, so that a rebuild can write
   * them again, and every table when that is the format record. The caller holds the write lock.
   */
  async dropDamaged(): Promise<void> {
    // What is written from here on is looked at anew.
    this.damage = undefined;
    const present = ((await namesIn(this.dir)) ?? [])
      .filter((name) => name.endsWith(".lance"))
      .map((name) => name.slice(0, -6));
    const drop = new Set<string>();
    const known = [FORMAT_TABLE, this.layout.rowsName, "vectors"];
    for (const name of known) {
      if (!present.includes(name) || drop.has(name)) continue;
      if (!(await this.isDamaged(name)) && !(await this.strays(name))) continue;
      if (name === FORMAT_TABLE) for (const every of present) drop.add(every);
      else drop.add(name);
    }
    // A documents table that is gone altogether is rebuilt from nothing.
    const { rowsName } = this.layout;
    const ledger = await this.bare();
    // One transaction decides it: the documents table goes, and what is dropped.
    ledger.write(() => {
      if (drop.has(rowsName) || !present.includes(rowsName)) ledger.fact(HAS + rowsName, false);
      for (const name of drop) ledger.fact(DROPPING + name);
      if (drop.size) ledger.dropping();
      // A rebuild writes the tables that are gone again from nothing, in a copy of the folder too.
      ledger.dropped(known.filter((name) => !present.includes(name)));
    });
    if (drop.size === 0) return;
    const remove = async () => {
      for (const name of drop) {
        this.tables.delete(name);
        await rm(join(this.dir, `${name}.lance`), { recursive: true, force: true });
      }
      await syncFolders(this.dir, this.dir);
      ledger.write(() => {
        for (const name of drop) ledger.fact(DROPPING + name, false);
        ledger.dropped([...drop]);
      });
      this.db = undefined;
    };
    await this.quiet(remove);
  }

  /**
   * On a server that follows a copy: the tables of the copy that the folder holds, and what is told
   * of a repair. Such a folder has no ledger, and gets none here.
   */
  follows?: {
    readonly tables: Record<string, string>;
    repaired(): Promise<void>;
    unrepaired(): Promise<void>;
    /** Why a file that the copy names no more could not be deleted, while it is there. */
    readonly undeleted?: unknown;
  };
  /**
   * Told once when a file of a table is lost or unreadable. A server that writes the index or
   * follows a copy sets it, and without it nothing looks.
   */
  onDamage?: (table: string) => void;
  /** The table whose files were found damaged. */
  damage?: string;
  private looking?: Promise<string | undefined>;

  /** What to do with the index when it is damaged. */
  get remedy(): string {
    if (!this.copy && !this.follows) return REBUILD;
    const rebuild = `${REBUILD[0]!.toLowerCase()}${REBUILD.slice(1)}`;
    if (this.unproven && this.damage !== undefined)
      return `Its copy in the bucket is damaged too. Restore a backup, or ${rebuild}`;
    if (!this.copy || this.copy.savedInCopy)
      return `\`gidx serve\` repairs it from its copy in the bucket and starts again: send the request again in a moment. If this stays, the copy cannot be used either: restore a backup, or ${rebuild}`;
    return `To go back to its copy in the bucket, stop the server and run \`gidx adopt\` with a new, empty folder: the saves that \`copy.lacking\` of the status counts are lost. Or ${rebuild}`;
  }

  /**
   * Called with what a read, a save or the upkeep failed with. When that can come from a damaged
   * file, this looks at the files themselves: a reader whose old version is gone finds the newest
   * one whole. Answers whether the index is damaged.
   */
  async suspect(error: unknown): Promise<boolean> {
    const code = error instanceof GroveIndexError ? error.code : undefined;
    const damage = isDamage(error);
    if (!this.onDamage || this.closed) return false;
    if (!damage && code !== "store_corrupt" && code !== "index_format_unsupported") return false;
    if (this.unproven || this.damage !== undefined) return this.damage !== undefined;
    // An index of another format is no damage, and nothing is written to it.
    if (code === "index_format_unsupported" && !(await lacksFile(this.folderOf(FORMAT_TABLE))))
      return false;
    // A lost file is found by its name. One that cannot be read is found by reading everything.
    this.looking ??= this.look(damage && !/not found/i.test(error.message))
      .then((table) => {
        if (table !== undefined && !this.closed) this.onDamage?.((this.damage = table));
        return table;
      })
      .finally(() => {
        this.looking = undefined;
      });
    return (await this.looking.catch(() => undefined)) !== undefined;
  }

  /** Reads all of a folder that was restored after damage. Fails when it is damaged again. */
  protected async prove(): Promise<void> {
    this.damage = await this.look(true);
    if (this.damage !== undefined) {
      await (this.follows ?? this.copy)?.unrepaired().catch(() => {});
      throw new GroveIndexError(
        "store_corrupt",
        "The index was restored from its copy in the bucket and is still damaged.",
        { hint: this.remedy, details: { table: this.damage } },
      );
    }
    await (this.follows ?? this.copy)?.repaired();
    this.unproven = false;
  }

  /** The first table with a file that is lost, or with `read` also with one that cannot be read. */
  private async look(read: boolean): Promise<string | undefined> {
    let found: string | undefined;
    // It is nobody's call, and reads what the folder holds.
    await this.showing.exit(() =>
      finishChanges(async () => {
        if (this.follows) {
          found = await this.followedDamaged(read);
          return;
        }
        // Only the upkeep and a drop of tables delete files, and both hold this lock.
        const timeoutMs = Number.POSITIVE_INFINITY;
        const held = await lock(this.dir, "upkeep", { timeoutMs, signal: this.resting.signal });
        try {
          found = await this.damaged(read);
        } finally {
          held.release();
        }
      }),
    );
    return found;
  }

  /** On a server that follows a copy. A table can be replaced meanwhile, so it looks twice then. */
  private async followedDamaged(read: boolean): Promise<string | undefined> {
    const { follows } = this;
    const { tables } = follows!;
    const found = await this.firstDamaged(Object.keys(tables), read);
    if (found === undefined || isDeepStrictEqual(follows!.tables, tables)) return found;
    return this.firstDamaged(Object.keys(follows!.tables), read);
  }

  private async damaged(read: boolean): Promise<string | undefined> {
    const ledger = await this.bare();
    const dropping = ledger.facts(DROPPING);
    const dropped = [...dropping, ...(JSON.parse(ledger.marks().dropped ?? "[]") as string[])];
    const pins = new Map([...(this.pins ?? [])].filter(([name]) => !dropped.includes(name)));
    const folders = (await readdir(this.dir)).filter((name) => name.endsWith(".lance"));
    const names = new Set([...pins.keys(), ...ledger.facts(HAS)]);
    if (folders.length || names.size) names.add(FORMAT_TABLE);
    // A table that is being made has no version yet.
    for (const folder of folders)
      if (await newest(join(this.dir, folder))) names.add(folder.slice(0, -".lance".length));
    for (const name of dropping) names.delete(name);
    return this.firstDamaged([...names], read, pins);
  }

  private async firstDamaged(
    names: string[],
    read: boolean,
    pins?: Map<string, number>,
  ): Promise<string | undefined> {
    for (const name of names)
      if (await lacksFile(this.folderOf(name), pins?.get(name))) return name;
    for (const name of names) if (await this.strays(name)) return name;
    if (read) for (const name of names) if (await this.isDamaged(name)) return name;
    return undefined;
  }

  /** Whether a table is not the one that the folder's copy holds. Unknown while the bucket is away. */
  private strays(name: string): Promise<boolean> {
    return this.copy?.strays(name).catch(() => false) ?? Promise.resolve(false);
  }

  /** Reads all of a table and its indexes. */
  private async isDamaged(name: string): Promise<boolean> {
    try {
      const t = await (await this.connection()).openTable(name);
      try {
        for await (const _batch of t.query());
        for (const { name: index } of await t.listIndices()) await t.prewarmIndex(index);
      } finally {
        t.close();
      }
      return false;
    } catch (error) {
      if (isDamage(error)) return true;
      throw error;
    }
  }
}
