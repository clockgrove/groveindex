/** Reads documents and their parts by name, by filter or in full. */
import { documentKey, PARTS, SOURCE_COLUMNS, toSource } from "../documents-table.ts";
import { checkDeadline } from "../deadline.ts";
import type * as Lance from "@lancedb/lancedb";
import { FIXED_COLUMNS, type FilterTerm, type RowName } from "../store.ts";
import { compileFilter } from "../where.ts";
import type { SidecarFields, Hit, SourceRow, StoredRow, StoreQuery } from "../store.ts";
import { FORGET_BATCH, present, sqlList, sqlString } from "./rows.ts";
import { LanceRoom } from "./room.ts";

/** The columns of a `RowName`. */
export const NAME_COLUMNS = ["key", "tree", "id", "path", "view", "viewKind"] as const;

export abstract class LanceReads extends LanceRoom {
  /** Every document of every collection, with the number of the save that wrote it. */
  async *everyDocument(): AsyncGenerator<{ collection: string; id: string; seq: number }> {
    const t = await this.table(this.layout.rowsName, "read");
    if (!t) return;
    const rows = t.query().where("_row = 'document'").select(["tree", "path", "_seq"]);
    for await (const batch of rows)
      for (const { tree, path, _seq } of batch)
        yield { collection: tree, id: path, seq: _seq ?? 0 };
  }

  /** The number of the save that wrote each of these documents, for those the index holds. */
  async storedSeqs(tree: string, paths: string[]): Promise<Map<string, number>> {
    const stored = new Map<string, number>();
    const t = paths.length ? await this.table(this.layout.rowsName, "read") : undefined;
    for (let i = 0; t && i < paths.length; i += FORGET_BATCH) {
      const keys = paths.slice(i, i + FORGET_BATCH).map((path) => documentKey(tree, path));
      const rows = await t
        .query()
        .where(`key IN (${sqlList(keys)})`)
        .select(["path", "_seq"])
        .toArray();
      // A row without a number is older than any number.
      for (const row of rows) stored.set(row.path, row._seq ?? 0);
    }
    return stored;
  }

  /** These documents as the index holds them, each with the number of the save that wrote it. */
  async heldDocuments(
    tree: string,
    paths: string[],
  ): Promise<Map<string, { source: SourceRow; seq: number }>> {
    const held = new Map<string, { source: SourceRow; seq: number }>();
    const name = this.layout.rowsName;
    const t = paths.length ? await this.table(name, "read") : undefined;
    const reads = t && (await this.readsOf(name, t));
    for (let i = 0; reads && i < paths.length; i += FORGET_BATCH) {
      checkDeadline();
      const keys = paths.slice(i, i + FORGET_BATCH).map((path) => documentKey(tree, path));
      const found = await reads.held.get(reads.version, keys, async (keys) => {
        const rows = await t
          .query()
          .where(`key IN (${sqlList(keys)})`)
          .select(["key", ...SOURCE_COLUMNS, "_seq"])
          .toArray();
        // A row without a number is older than any number.
        return new Map(rows.map((row) => [row.key, { source: toSource(row), seq: row._seq ?? 0 }]));
      });
      // Each caller has its own: what is kept is as the table has it.
      for (const { source, seq } of found.values())
        held.set(source.path, { source: { ...source }, seq });
    }
    return held;
  }

  /** Keeps the parts among the rows `where` matches: a folder's table holds other rows too. */
  protected parts(where?: string): string | undefined {
    return where ? `${PARTS} AND (${where})` : PARTS;
  }

  /** How many parts of documents the rows hold, or how many of them `where` leaves. */
  protected countParts(t: Lance.Table, where?: string): Promise<number> {
    return t.countRows(this.parts(where));
  }

  protected readFields(o: Record<string, unknown>): Record<string, unknown> {
    const fields: Record<string, unknown> = {};
    for (const [n, type] of Object.entries(this.layout.fields)) {
      if (!present(o[n])) continue;
      fields[n] = type === "strings" ? Array.from(o[n] as Iterable<string>) : o[n];
    }
    return fields;
  }

  protected toRow(o: Record<string, unknown>): StoredRow {
    checkDeadline();
    const list = (v: unknown) => (v as { toArray(): ArrayLike<unknown> }).toArray();
    const r: Record<string, unknown> = {};
    for (const n of FIXED_COLUMNS) {
      if (
        n === "fields" ||
        n === "viewKind" ||
        n === "viewAnchor" ||
        n === "provenance" ||
        n === "metadata" ||
        !present(o[n])
      )
        continue;
      r[n] = o[n];
    }
    r.fields = this.readFields(o);
    if (present(o._searchText) && o._searchText !== o.text) r.searchText = o._searchText;
    if (present(o.viewKind)) r.viewKind = o.viewKind;
    if (present(o.viewAnchor)) r.anchor = JSON.parse(o.viewAnchor as string);
    if (present(o.provenance)) r.provenance = JSON.parse(o.provenance as string);
    if (present(o.metadata)) {
      const stored = JSON.parse(o.metadata as string);
      if (Array.isArray(stored)) {
        if (stored[0] !== null) r.metadata = stored[0];
        if (stored[1]) r.sidecar = stored[1];
        if (stored[2]) r.passageLabel = stored[2];
      } else r.metadata = stored;
    }
    if (this.layout.spaces.some((s) => o[s.column] !== undefined)) {
      const vectors: Record<string, Float32Array> = {};
      for (const s of this.layout.spaces) {
        if (present(o[s.column])) vectors[s.id] = Float32Array.from(list(o[s.column]) as number[]);
      }
      r.vectors = vectors;
    }
    return r as unknown as StoredRow;
  }

  async sidecars(tree: string, ids?: string[]): Promise<Map<string, SidecarFields>> {
    const byId = new Map<string, SidecarFields>();
    const table = await this.table(this.layout.rowsName, "read");
    if (!table) return byId;
    const rows = await table
      .query()
      .select(["id", "metadata"])
      .where(
        `tree = ${sqlString(tree)} AND metadata IS NOT NULL${ids ? ` AND id IN (${sqlList(ids)})` : ""}`,
      )
      .toArray();
    for (const row of rows) {
      if (byId.has(row.id)) continue;
      const stored = JSON.parse(row.metadata);
      if (Array.isArray(stored) && stored[1]) byId.set(row.id, stored[1]);
    }
    return byId;
  }

  async *scan(
    filter: NonNullable<StoreQuery["filter"]>,
    o: Pick<StoreQuery, "vectors" | "searchText"> = {},
  ): AsyncIterable<Hit[]> {
    const t = await this.table(this.layout.rowsName, "read");
    if (t)
      yield* this.scanRows(t, compileFilter(filter, this.layout.fields, await this.missing(t)), o);
  }

  async *names(filter: FilterTerm[]): AsyncIterable<RowName[]> {
    const t = await this.table(this.layout.rowsName, "read");
    if (!t) return;
    const where = compileFilter(filter, this.layout.fields, await this.missing(t));
    const query = t.query().select([...NAME_COLUMNS]);
    const parts = this.parts(where);
    for await (const batch of parts ? query.where(parts) : query) {
      checkDeadline();
      const column = (name: string) => batch.getChild(name)?.toArray() as unknown as string[];
      const all = {
        key: column("key"),
        tree: column("tree"),
        id: column("id"),
        path: column("path"),
        view: column("view"),
        viewKind: column("viewKind"),
      };
      yield Array.from({ length: batch.numRows }, (_, i) => ({
        key: all.key[i] as string,
        tree: all.tree[i] as string,
        id: all.id[i] as string,
        path: all.path[i] as string,
        view: all.view[i] as string,
        viewKind: all.viewKind[i] as RowName["viewKind"],
      }));
    }
  }

  protected async *scanRows(
    t: Lance.Table,
    where?: string,
    o?: Pick<StoreQuery, "vectors" | "searchText">,
  ): AsyncIterable<Hit[]> {
    const all = t.query().select(this.columns(await this.missing(t), o));
    const parts = this.parts(where);
    const query = parts ? all.where(parts) : all;
    let page: Hit[] = [];
    for await (const batch of query) {
      for (const row of batch) {
        page.push({ row: this.toRow(row), score: 0 });
        if (page.length === 256) {
          yield page;
          page = [];
        }
      }
    }
    if (page.length) yield page;
  }
}
