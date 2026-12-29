/** The tables of a reindex, beside the one that counts. */
import { createHash } from "node:crypto";
import { documentKey, embeddersRecord, SOURCE_COLUMNS, toSource } from "../documents-table.ts";
import { BESIDE, Ledger, type Mark } from "../ledger.ts";
import { checkDeadline } from "../deadline.ts";
import type * as Lance from "@lancedb/lancedb";
import type { Reindex } from "../reindex.ts";
import { VECTOR_COLUMN_PREFIX } from "../store.ts";
import type { EmbedderRecord } from "../store.ts";
import type { UpkeepWork } from "../telemetry.ts";
import {
  type LanceStoreOptions,
  type Stamped,
  type TableLayout,
  tableLayout,
  vectorColumn,
} from "./layout.ts";
import {
  FORGET_BATCH,
  SEGMENT,
  merge,
  pagesOf,
  pathsWhere,
  present,
  sizeOfAll,
  sqlList,
} from "./rows.ts";
import { KEEP_VERSIONS_MS, type Turn, isConflict } from "./compact.ts";
import { LanceRewrite } from "./rewrite.ts";
import { noted } from "./work.ts";

/** 16 bytes that tell values apart, as a string of as many characters. */
const digest = (values: unknown[]) =>
  createHash("sha256").update(JSON.stringify(values)).digest().toString("latin1", 0, 16);

/** A column's value, a list as an array. */
const plainValue = (v: unknown): unknown =>
  typeof v === "object" && v !== null ? Array.from(v as Iterable<unknown>) : v;

export abstract class LanceBeside extends LanceRewrite {
  // Defined by the subjects that build on this one.
  protected abstract drop(names: string[]): Promise<void>;

  /** The documents table that other embedders have in this folder, with this store's fields. */
  layoutOf(embedders: LanceStoreOptions["embedders"]): TableLayout {
    return tableLayout({ embedders, fields: this.layout.fields });
  }

  /**
   * What each document of a table is, by its key: its record, the number of the save that wrote
   * it and its fields. A patch of a document that a waiting save will replace keeps the number,
   * so the fields count too. Two tables that say the same of a document hold the same one.
   */
  private async stamps(
    name: string,
    of?: { tree: string; paths: string[] },
  ): Promise<Map<string, Stamped>> {
    const t = await this.table(name, "read");
    const found = new Map<string, Stamped>();
    if (!t) return found;
    const fixed = this.schemas("", { rowsName: "", fields: {}, spaces: [] }).fields;
    const known = new Set(fixed.map((field) => field.name));
    const fields = (await t.schema()).fields
      .map((field) => field.name)
      .filter((column) => !known.has(column) && !column.startsWith(VECTOR_COLUMN_PREFIX))
      .sort();
    const ofFields = new Map<string, string>();
    const columns = ["_row", ...SOURCE_COLUMNS, "_seq", ...fields];
    const all = `_row IN ('document', 'part')`;
    const where = of ? `${pathsWhere(of.tree, of.paths)} AND ${all}` : all;
    for await (const batch of t.query().where(where).select(columns)) {
      checkDeadline();
      for (const row of batch) {
        const key = documentKey(row.tree, row.path);
        if (row._row === "part") {
          if (ofFields.has(key)) continue;
          const values = fields.flatMap((column) => {
            const value = plainValue(row[column]);
            return present(value) ? [[column, value]] : [];
          });
          ofFields.set(key, values.length ? digest(values) : "");
        } else {
          const { origin, version, sha256, meta } = toSource(row);
          const stamp = digest([origin, version, sha256, meta, row._seq ?? 0]);
          found.set(key, { tree: row.tree, path: row.path, stamp });
        }
      }
    }
    for (const [key, document] of found) {
      const values = ofFields.get(key);
      if (values) document.stamp = digest([document.stamp, values]);
    }
    return found;
  }

  /**
   * How a table beside this one differs from it: the documents it lacks or has otherwise, and
   * those it has too much. `total` counts this table's. With `only`, by collection, it reads and
   * compares just those documents.
   */
  async differences(
    name: string,
    only?: Map<string, string[]>,
  ): Promise<{ total: number; lacking: Stamped[]; over: Stamped[] }> {
    const all = { total: 0, lacking: [] as Stamped[], over: [] as Stamped[] };
    for (const of of only ? pagesOf(only) : [undefined]) {
      const own = await this.stamps(this.layout.rowsName, of);
      const other = await this.stamps(name, of);
      all.total += own.size;
      for (const [key, d] of own) if (other.get(key)?.stamp !== d.stamp) all.lacking.push(d);
      for (const [key, d] of other) if (!own.has(key)) all.over.push(d);
    }
    return all;
  }

  /** Every row of these documents of a collection, with the vectors of `spaces` alone. */
  async rowsOf(
    tree: string,
    paths: string[],
    spaces: string[] = [],
  ): Promise<Record<string, unknown>[]> {
    const t = await this.table(this.layout.rowsName, "read");
    if (!t) return [];
    return this.rowsWith(t, pathsWhere(tree, paths), spaces.map(vectorColumn));
  }

  private async rowsWith(
    t: Lance.Table,
    where: string,
    vectors: string[] = [],
  ): Promise<Record<string, unknown>[]> {
    const columns = (await t.schema()).fields
      .map(({ name }) => name)
      .filter((name) => !name.startsWith(VECTOR_COLUMN_PREFIX) || vectors.includes(name));
    const rows: Record<string, unknown>[] = [];
    for await (const batch of t.query().where(where).select(columns)) {
      checkDeadline();
      for (const row of batch)
        rows.push(Object.fromEntries(columns.map((column) => [column, plainValue(row[column])])));
    }
    return rows;
  }

  /** The column a vector of the space `id` goes to. */
  columnOf(id: string): string {
    return vectorColumn(id);
  }

  /** The change of embedders that this program works on. */
  reindex?: Reindex;

  /**
   * The media of a documents table that has no vector in a space that takes it: the names of its
   * parts, each with its document. `takes` has the ids of the spaces for each kind of view.
   */
  async withoutVector(
    name: string,
    takes: Record<string, string[]>,
    only?: { tree: string; paths: string[] },
  ): Promise<Map<string, { tree: string; path: string }>> {
    const lacking = new Map<string, { tree: string; path: string }>();
    const t = await this.table(name, "read");
    const spaces = [...new Set(Object.values(takes).flat())];
    if (!t || !spaces.length) return lacking;
    const held = new Set((await t.schema()).fields.map((field) => field.name));
    const known = spaces.filter((id) => held.has(vectorColumn(id)));
    const segments = new Set<string>();
    const query = t
      .query()
      .where(
        `${only ? `${pathsWhere(only.tree, only.paths)} AND ` : ""}_row = 'part' AND viewKind IN (${sqlList(Object.keys(takes))})`,
      )
      .select(
        new Map([
          ...["key", "tree", "path", "viewKind"].map((column) => [column, column] as const),
          ...known.map((id, i) => [`has${i}`, `${vectorColumn(id)} IS NOT NULL`] as const),
        ]),
      );
    const names = new Map<string, Set<string>>();
    for await (const batch of query)
      for (const row of batch) {
        const has = known.filter((_, i) => row[`has${i}`]);
        // A part of a clip that a job cut has the vector for the whole.
        const whole = String(row.key).replace(SEGMENT, "");
        if (whole !== row.key) {
          for (const id of has) segments.add(`${whole}\0${id}`);
          continue;
        }
        const lacks = (takes[row.viewKind] ?? []).filter((id) => !has.includes(id));
        if (!lacks.length) continue;
        lacking.set(whole, { tree: row.tree, path: row.path });
        names.set(whole, new Set(lacks));
      }
    for (const [key, lacks] of names)
      if ([...lacks].every((id) => segments.has(`${key}\0${id}`))) lacking.delete(key);
    return lacking;
  }

  /**
   * The bytes a table for `layout` can take beside this one: with its other columns as they are,
   * and twice, as an upkeep writes a table again before the files it replaces go.
   */
  async besideBytes(layout: TableLayout): Promise<number> {
    const t = await this.table(this.layout.rowsName, "read");
    if (!t) return 0;
    const parts = await t.countRows("_row = 'part'");
    const vectors = ({ spaces }: TableLayout) =>
      4 * parts * spaces.reduce((sum, { dimension }) => sum + dimension, 0);
    const rest = Math.max(0, (await this.measured()).table - vectors(this.layout));
    // The table can be written again once, and the cache keeps what was embedded.
    return 2 * (rest + vectors(layout)) + vectors(layout);
  }

  /** Marks a table as one that a reindex fills, before it has rows. The caller holds the step lock. */
  async markBeside(layout: TableLayout): Promise<void> {
    (await this.ledger(true)).fact(BESIDE + layout.rowsName);
  }

  /**
   * Writes documents to the table beside this one, each with all its rows, in place of what that
   * has of them. A document that this table does not hold any more, or holds otherwise by now, is
   * left out: a removal made while its vectors were is not undone. The caller holds the step lock.
   */
  async putBeside(
    layout: TableLayout,
    documents: { of: Stamped; records: Record<string, unknown>[] }[],
  ): Promise<Stamped[]> {
    const written: Stamped[] = [];
    for (const [tree, group] of Map.groupBy(documents, ({ of }) => of.tree)) {
      const paths = group.map(({ of }) => of.path);
      const now = await this.stamps(this.layout.rowsName, { tree, paths });
      const whole = group.filter(
        ({ of }) => now.get(documentKey(tree, of.path))?.stamp === of.stamp,
      );
      if (!whole.length) continue;
      const records = whole.flatMap((document) => document.records);
      await this.room(sizeOfAll(records), false);
      const ledger = await this.ledger(true);
      // The state that a server went on from can have the job that fills the table, and not its mark.
      if (!ledger.facts(BESIDE).includes(layout.rowsName)) await this.markBeside(layout);
      const t = (await this.table(layout.rowsName, "write", layout))!;
      await this.beforeRows(t, ledger, layout);
      await this.sameColumns(t);
      const where = pathsWhere(
        tree,
        whole.map(({ of }) => of.path),
      );
      const takesOut = await this.takesOut(t, where, true, records);
      if (takesOut || (await t.countRows(where)))
        await this.batch(async () => {
          await this.goodbye(where, true, layout.rowsName);
          const spaces = layout.spaces.map(({ id, column }) => [id, column] as const);
          await this.kept(
            records
              .filter(({ _row }) => _row === "part")
              .map((record) => ({
                tree,
                sha256: record.sha256 as string,
                vectors: Object.fromEntries(
                  spaces.flatMap(([id, column]) =>
                    record[column] ? [[id, record[column] as Float32Array]] : [],
                  ),
                ),
              })),
          );
        });
      await this.surely(t, async () =>
        merge(t, "key", takesOut ? where : undefined).execute(await this.wholeRows(t, records)),
      );
      written.push(...whole.map(({ of }) => of));
    }
    return written;
  }

  /**
   * Takes documents out of a table beside this one, unless this one holds them the same by now.
   * What they leave behind is recorded first. The caller holds the step lock.
   */
  async takeBeside(name: string, documents: Stamped[]): Promise<void> {
    if (!(await this.aside()).includes(name)) return;
    for (const [tree, group] of Map.groupBy(documents, (document) => document.tree))
      for (let i = 0; i < group.length; i += FORGET_BATCH) {
        const paths = group.slice(i, i + FORGET_BATCH).map(({ path }) => path);
        const own = await this.stamps(this.layout.rowsName, { tree, paths });
        const other = await this.stamps(name, { tree, paths });
        const gone = [...other].flatMap(([key, { path, stamp }]) =>
          own.get(key)?.stamp === stamp ? [] : [path],
        );
        if (!gone.length) continue;
        const where = pathsWhere(tree, gone);
        await this.batch(() => this.goodbye(where, false, name));
        const t = await this.table(name, "modify");
        if (t) await this.surely(t, () => t.delete(where));
      }
  }

  /**
   * What was found in each table beside this one that this one does not hold the same, and the mark
   * up to which it was looked for. From there on only what is written can differ.
   */
  protected readonly stale = new Map<string, { mark: Mark; documents: Stamped[] }>();

  /** Looks for more of it. `marked` reads the ledger with the step lock held. */
  protected async findStale(
    names: string[],
    marked: (read: () => void) => Promise<boolean>,
  ): Promise<boolean> {
    const ledger = await this.ledger(true);
    const since = new Map<string, ReturnType<Ledger["since"]>>();
    const read = () => {
      for (const name of names) since.set(name, ledger.since(this.stale.get(name)?.mark));
    };
    if (!(await marked(read))) return false;
    for (const [name, { mark, written }] of since) {
      const documents = written ? this.stale.get(name)!.documents : [];
      for (const of of written ? pagesOf(written) : [undefined]) {
        const own = await this.stamps(this.layout.rowsName, of);
        for (const [key, document] of await this.stamps(name, of))
          if (own.get(key)?.stamp !== document.stamp) documents.push(document);
      }
      this.stale.set(name, { mark, documents });
    }
    return true;
  }

  /**
   * Takes new rows into the search indexes of a table beside this one, and builds those it is
   * due. Saves go on. Answers whether it is done, which a save can prevent.
   */
  async indexBeside(layout: TableLayout): Promise<boolean> {
    const name = layout.rowsName;
    const did: UpkeepWork[] = [];
    const turn: Turn = { held: await this.waited("upkeep"), did };
    const began = performance.now();
    try {
      const t = await this.table(name, "read", layout);
      if (!t) return true;
      if (!(await this.moves(turn, name, t))) return false;
      for (const column of await this.vectorsDue(t, layout))
        await noted(did, { kind: "indexes", table: name, t, column }, () =>
          t.createIndex(column, { config: this.vectorIndex(), replace: true }),
        );
      const { before } = await this.staying(name, t, Date.now() - KEEP_VERSIONS_MS);
      const done = await noted(did, { kind: "indexes", table: name, t }, () =>
        this.pruned(t, before, turn),
      );
      return done !== false;
    } catch (error) {
      this.untidy = true;
      if (!isConflict(error)) throw error;
      return false;
    } finally {
      turn.held?.release();
      this.tended(began, did);
    }
  }

  /**
   * Makes the table beside this one the one that counts, in one commit: its record of the
   * embedders is then the newest, and it has this table's records of what each collection was
   * built from. This table is left as it is. The caller holds the step lock, and found nothing
   * that differs in this hold.
   */
  async switchTo(layout: TableLayout, records: EmbedderRecord[]): Promise<void> {
    const own = await this.table(this.layout.rowsName, "read");
    const built = own ? await this.rowsWith(own, "_row = 'built'") : [];
    const t = (await this.table(layout.rowsName, "write", layout))!;
    const ledger = await this.ledger(true);
    await this.beforeRows(t, ledger, layout);
    await this.sameColumns(t);
    // Before the commit, so that no upkeep takes this table for one that a rebuild left.
    ledger.fact(BESIDE + this.layout.rowsName);
    // Later than the record that counts now, also when the clock was set back.
    const at = Math.max(Date.now(), ((await this.recorded())?.at ?? 0) + 1);
    const rows = [embeddersRecord(records, at), ...built];
    await this.surely(t, async () =>
      merge(t, "key", "_row = 'built'").execute(await this.wholeRows(t, rows)),
    );
    ledger.fact(BESIDE + layout.rowsName, false);
  }

  /** Drops the tables of a reindex, and the cached vectors that only they used. The caller holds the step lock. */
  async dropBeside(): Promise<void> {
    const names = await this.aside();
    if (!names.length) return;
    await this.batch(() => this.forgetUnused());
    await this.quiet(() => this.drop(names));
    this.tendLater();
  }
}
