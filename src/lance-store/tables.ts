/** Opens and creates the tables, and checks their format and columns. */
import { connectFolder, syncFolders } from "../durable.ts";
import { EMBEDDERS_KEY, RECORD_COLUMNS, toEmbedders } from "../documents-table.ts";
import { checkDeadline } from "../deadline.ts";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, opendir, readdir, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import type * as Arrow from "apache-arrow";
import type * as Lance from "@lancedb/lancedb";
import { GroveIndexError } from "../errors.ts";
import { namesIn } from "../lance-files.ts";
import { TableReads, versionRead } from "../table-reads.ts";
import {
  checkFormat,
  FORMAT_TABLE,
  type IndexFormat,
  initializeFormat,
  unsupportedFormat,
} from "../index-format.ts";
import { VECTOR_COLUMN_PREFIX } from "../store.ts";
import type { EmbedderRecord, StoreQuery } from "../store.ts";
import { present, sqlString } from "./rows.ts";
import { DOCUMENTS, type Mode } from "./layout.ts";
import { sharedSession } from "./session.ts";
import { LanceShown } from "./shown.ts";

export abstract class LanceTables extends LanceShown {
  protected async highestSeq(): Promise<number> {
    const t = await this.table(this.layout.rowsName, "read");
    let highest = 0;
    if (t)
      for await (const batch of t.query().where("_seq IS NOT NULL").select(["_seq"]))
        for (const seq of batch.getChild("_seq")!) highest = Math.max(highest, seq as number);
    return highest;
  }

  /** Whether searches of this folder read this store's table, and not one of other embedders. */
  async counts(name = this.documentsTable): Promise<boolean> {
    return ((await this.recorded())?.table ?? this.documentsTable) === name;
  }

  protected schemas(name: string, layout = this.layout): Arrow.Schema {
    const { Schema, Field, Utf8, Float32, Float64, FixedSizeList, List } = this.m.arrow;
    const str = (n: string, nullable = true) => new Field(n, new Utf8(), nullable);
    const vec = (n: string, dimension: number) =>
      new Field(n, new FixedSizeList(dimension, new Field("item", new Float32(), true)), true);
    if (name === layout.rowsName) {
      // Only a part has the columns after these, and the table holds other rows too.
      return new Schema([
        str("key", false),
        ...RECORD_COLUMNS.slice(0, -1).map((n, i) => str(n, i > 0)),
        new Field("_seq", new Float64(), true),
        str("tree"),
        str("id"),
        str("uri"),
        str("path"),
        str("sha256"),
        str("view"),
        str("viewKind"),
        str("viewAnchor"),
        str("text"),
        str("_searchText"),
        str("provenance"),
        str("metadata"),
        ...Object.entries(layout.fields).map(([n, type]) =>
          type === "number"
            ? new Field(n, new Float64(), true)
            : type === "strings"
              ? new Field(n, new List(new Field("item", new Utf8(), true)), true)
              : str(n),
        ),
        ...layout.spaces.map((s) => vec(s.column, s.dimension)),
      ]);
    }
    if (name === "vectors") {
      return new Schema([
        str("sha256", false),
        str("view", false),
        str("embedder", false),
        new Field("vec", new List(new Field("item", new Float32(), true)), false),
      ]);
    }
    throw new Error("Unknown Lance table layout");
  }

  async ready(): Promise<boolean> {
    try {
      await (await opendir(this.dir)).close();
      return true;
    } catch {
      return false;
    }
  }

  format(): Promise<IndexFormat | undefined> {
    return this.guard("read");
  }

  /** The folder's format record as last read, and whether it named this program as the writer. */
  protected formatRead?: { version: string; record: IndexFormat; written: boolean };

  /** What was read of this table, with the version that a read of it sees from here on. */
  protected async readsOf(name: string, t: Lance.Table) {
    let kept = this.tableReads.get(t);
    if (!kept)
      this.tableReads.set(
        t,
        (kept = { held: new TableReads(), records: new TableReads(), cached: new TableReads() }),
      );
    // A table that searches see at the copy's version stands at it.
    const shown = this.shown.get(name)?.t === t;
    return { ...kept, version: await versionRead(t, shown ? undefined : this.folderOf(name)) };
  }

  /** The record that a documents table holds under this key, as text. */
  protected async recordIn(name: string, t: Lance.Table, key: string): Promise<string | undefined> {
    const { records, version } = await this.readsOf(name, t);
    checkDeadline();
    const found = await records.get(version, [key], async () => {
      const [row] = await t
        .query()
        .where(`key = ${sqlString(key)}`)
        .select(["_record"])
        .toArray();
      return new Map(row ? [[key, row._record as string]] : []);
    });
    return found.get(key);
  }

  protected async guard(mode: Mode): Promise<IndexFormat | undefined> {
    // Listing local tables through a connection would create a missing root on read.
    const names = (
      await readdir(this.dir, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return [];
        throw error;
      })
    )
      .filter((entry) => entry.isDirectory() && entry.name.endsWith(".lance"))
      .map((entry) => entry.name.slice(0, -6));
    if (names.includes(FORMAT_TABLE)) {
      const { tables } = this;
      // Every table a call opens asks. The record is read again once its table has a new version.
      const at = (t: Lance.Table) => versionRead(t, this.folderOf(FORMAT_TABLE));
      const open = tables.get(FORMAT_TABLE);
      let version = open && (await at(open).catch(() => undefined));
      const known = this.formatRead;
      if (known && known.version === version && (known.written || mode === "read"))
        return { ...known.record };
      const writing = mode !== "read";
      const record = await checkFormat(await this.connection(), writing, tables, async (t) => {
        version = await at(t);
      });
      if (version && tables === this.tables)
        this.formatRead = { version, record: { ...record }, written: writing };
      return record;
    }
    this.tables.delete(FORMAT_TABLE);
    if (names.length) throw unsupportedFormat();
    if (mode !== "write") return undefined;

    // Lance creates a visible directory before committing its first manifest. Publish both
    // together so concurrent readers see either a new root or a complete format record.
    this.db = undefined;
    await mkdir(this.dir, { recursive: true });
    const staging = await mkdtemp(join(this.dir, ".format-"));
    try {
      const db = await connectFolder(this.m.lancedb, staging, sharedSession(this.m.lancedb));
      let record: IndexFormat;
      try {
        record = await initializeFormat(db);
      } finally {
        db.close();
      }
      const folder = `${FORMAT_TABLE}.lance`;
      await rename(join(staging, folder), join(this.dir, folder));
      // The store's folder can be new, and those above it.
      await syncFolders(this.dir);
      return record;
    } finally {
      await rm(staging, { recursive: true, force: true });
    }
  }

  /**
   * The table, or undefined when it is missing in read mode. A table folder without
   * `_versions` (found by stat), or a store folder deleted under an open handle, means rebuild:
   * a writer recreates the table. That forgets the rows' documents with them, so the next
   * freshness pass re-adds every file.
   */
  protected async table(
    name: string,
    mode: Mode,
    layout = this.layout,
  ): Promise<Lance.Table | undefined> {
    checkDeadline();
    if (mode === "read" && this.pins && this.showing.getStore()) return this.shownTable(name);
    await this.guard(mode);
    const folder = join(this.dir, `${name}.lance`);
    const files = (part: string) => namesIn(join(folder, part));
    // LanceDB makes the folder of a new table's versions before the first of them. Until that is
    // there, for a moment or for good after a kill, there is no table. Rows come after it, so rows
    // beside an empty folder of versions are damage, which opening the table reports, unless a
    // reset is dropping the table.
    const versions = await files("_versions");
    const present =
      versions !== undefined &&
      (versions.some((file) => /^\w+\.manifest$/.test(file)) ||
        (!!(await files("data"))?.length && !(await this.dropping(name))));
    checkDeadline();
    if (present) {
      const open = this.tables.get(name);
      if (open) return open;
      return this.openTable(name);
    }
    this.tables.delete(name);
    // A table the folder has had and no reset dropped, as LanceDB says of one it cannot find:
    // reported as damage when it is gone altogether or has no version left. One that lost the
    // folder of its versions is made again, unless a copy in a bucket would get the empty table.
    if (
      (await this.has(name)) &&
      (versions !== undefined || !existsSync(folder) || (await this.bare()).copied())
    )
      throw new Error(`Not found: ${folder}/_versions`);
    if (mode !== "write") return undefined;
    await rm(folder, { recursive: true, force: true });
    // The removed tables are gone from the disk before new ones take their place, and before the
    // ledger forgets the files of theirs that it lists to delete.
    await syncFolders(this.dir, this.dir);
    // For a copy of the folder: a table of this name that it holds is another one.
    (await this.bare()).dropped([name]);
    // A deleted store folder leaves the connection pointing at nothing; connect afresh.
    this.db = undefined;
    const t = await (await this.connection()).createEmptyTable(name, this.schemas(name, layout), {
      mode: "overwrite",
    });
    // Two merges that overlap can then never leave one key twice.
    if (name === layout.rowsName) await t.setUnenforcedPrimaryKey("key");
    this.tables.set(name, t);
    return t;
  }

  private async openTable(name: string): Promise<Lance.Table> {
    const { tables } = this;
    const t = await (await this.connection()).openTable(name);
    // A field declared with another type is refused before anything is written.
    if (name === this.layout.rowsName)
      await this.missing(t).catch((error) => {
        t.close();
        throw error;
      });
    // Another read can have opened it meanwhile.
    const other = tables.get(name);
    if (other) t.close();
    else tables.set(name, t);
    return other ?? t;
  }

  protected scalarColumns(name: string, layout = this.layout): string[] {
    if (name === layout.rowsName)
      return ["tree", "key", "id", "uri", "path", "sha256", "viewKind", "_row", "_origin"];
    if (name === "vectors") return ["embedder", "sha256"];
    return [];
  }

  private async select(name: string, where: string): Promise<Record<string, unknown>[]> {
    const t = await this.table(name, "read");
    if (!t) return [];
    checkDeadline();
    return (await t.query().where(where).toArray()) as Record<string, unknown>[];
  }

  /**
   * The columns a read of rows takes. The vectors, and the words the text index holds for a row, are
   * for writing it again: only a read that asked for them takes them.
   */
  protected columns(
    missing: string[],
    { vectors, searchText }: Pick<StoreQuery, "vectors" | "searchText"> = {},
  ): string[] {
    const names = this.schemas(this.layout.rowsName)
      .fields.map((f) => f.name)
      .filter((n) => !missing.includes(n) && !(RECORD_COLUMNS as readonly string[]).includes(n));
    return vectors
      ? names
      : names.filter(
          (n) => (searchText || n !== "_searchText") && !n.startsWith(VECTOR_COLUMN_PREFIX),
        );
  }

  /**
   * Declared fields a table of rows is known to have a column for, so that a search need not ask.
   * The version searches read gets a new column later than the one a save writes.
   */
  protected stored = new WeakMap<Lance.Table, Set<string>>();

  /** The declared fields the rows have no column for yet: no document has set them. */
  protected async missing(t: Lance.Table, layout = this.layout): Promise<string[]> {
    const declared = Object.keys(layout.fields);
    const stored = this.stored.get(t) ?? new Set();
    this.stored.set(t, stored);
    if (declared.every((name) => stored.has(name))) return [];
    const typesOf = (schema: Arrow.Schema) =>
      new Map(schema.fields.map((f) => [f.name, String(f.type)]));
    const held = typesOf(await t.schema());
    const wanted = typesOf(this.schemas(layout.rowsName, layout));
    return declared.filter((name) => {
      if (!held.has(name)) return true;
      if (held.get(name) !== wanted.get(name))
        throw new GroveIndexError(
          "invalid_input",
          `The field "${name}" is declared as ${layout.fields[name]}, but the index holds it as ${
            { Utf8: "a string", Float64: "a number" }[held.get(name)!] ?? "strings"
          }.`,
          { hint: "Declare it with that type, or give the new field another name." },
        );
      if (layout === this.layout) stored.add(name);
      return false;
    });
  }

  /** Adds the columns of declared fields the rows lack. Returns whether there were any. */
  protected async addFields(t: Lance.Table, layout = this.layout): Promise<boolean> {
    // Recovery can have put the table back to before an interrupted change.
    this.stored.delete(t);
    const missing = await this.missing(t, layout);
    if (!missing.length) return false;
    // LanceDB cannot read the schema its own client sends for this, so the types are given in SQL.
    const types = { string: "Utf8", version: "Utf8", number: "Float64", strings: "List(Utf8)" };
    await t.addColumns(
      missing.map((name) => ({
        name,
        valueSql: `arrow_cast(NULL, '${types[layout.fields[name]!]}')`,
      })),
    );
    return true;
  }

  /** Every documents table of the folder, whatever embedders it is of. */
  protected async documentTables(): Promise<string[]> {
    return ((await namesIn(this.dir)) ?? [])
      .filter((name) => name.startsWith(DOCUMENTS) && name.endsWith(".lance"))
      .map((name) => name.slice(0, -6));
  }

  /** A folder's record is the one written last, in any of its documents tables. */
  protected async recorded(): Promise<
    { records: EmbedderRecord[]; at: number; table: string } | undefined
  > {
    let newest: (ReturnType<typeof toEmbedders> & { table: string }) | undefined;
    for (const name of await this.documentTables()) {
      const t = await this.table(name, "read");
      if (!t) continue;
      const _record = await this.recordIn(name, t, EMBEDDERS_KEY);
      const held = _record === undefined ? undefined : toEmbedders({ _record });
      if (held && (!newest || held.at > newest.at)) newest = { ...held, table: name };
    }
    return newest;
  }

  /** Every table but the format record, those of other declared fields and embedders included. */
  protected async tablesHeld(): Promise<string[]> {
    const names = await (await this.connection()).tableNames();
    const held: string[] = [];
    for (const name of names)
      if (name !== FORMAT_TABLE && (await this.table(name, "read"))) held.push(name);
    return held;
  }
}
