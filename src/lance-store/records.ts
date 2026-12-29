/** The records beside the documents: sources, collections and embedders. */
import {
  builtKey,
  builtRecord,
  documentKey,
  documentRecord,
  embeddersRecord,
  SOURCE_COLUMNS,
  toBuilt,
  toSource,
} from "../documents-table.ts";
import { BESIDE } from "../ledger.ts";
import { checkDeadline } from "../deadline.ts";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { HEARD, heardMark } from "../transcriber.ts";
import type { BuiltFrom, CollectionRecord, EmbedderRecord, SourceRow } from "../store.ts";
import { sqlString } from "./rows.ts";
import { DOCUMENTS } from "./layout.ts";
import { LanceCommits } from "./commits.ts";

export abstract class LanceRecords extends LanceCommits {
  async embedders(): Promise<EmbedderRecord[]> {
    return (await this.recorded())?.records ?? [];
  }

  /**
   * The collections with rows in documents tables other than `current`, by table. Those of a
   * reindex are not among them.
   */
  protected async besides(current: string): Promise<Map<string, string[]>> {
    const found = new Map<string, string[]>();
    const aside = await this.aside();
    for (const name of await this.documentTables()) {
      if (aside.includes(name)) continue;
      const t = name === current ? undefined : await this.table(name, "read");
      if (!t || !(await t.countRows("tree IS NOT NULL"))) continue;
      const trees = new Set<string>();
      for await (const batch of t.query().where("tree IS NOT NULL").select(["tree"]))
        for (const row of batch) trees.add(row.tree);
      found.set(name, [...trees]);
    }
    return found;
  }

  /**
   * What the tables of earlier embedders still hold. A collection that the current one has too
   * was built again, so `over` is what its rebuild left. `waiting` were not built again yet.
   */
  protected async earlier(): Promise<{ current: string; over: string[]; waiting: string[] }> {
    const none = { current: this.layout.rowsName, over: [], waiting: [] };
    if ((await this.documentTables()).length < 2) return none;
    const current = (await this.recorded())?.table;
    if (current === undefined) return none;
    const trees = new Set([...(await this.besides(current)).values()].flat());
    const t = await this.table(current, "read");
    const over: string[] = [];
    const waiting: string[] = [];
    for (const tree of trees)
      ((await t?.countRows(`tree = ${sqlString(tree)}`)) ? over : waiting).push(tree);
    return { current, over, waiting };
  }

  /** Is this layout set aside? An ordinary reopen must not start a new ledger WAL. */
  async isAside(): Promise<boolean> {
    if (!existsSync(join(this.dir, "ledger.db"))) return false;
    const names = await this.documentTables();
    if (names.length < 2 || !names.includes(this.layout.rowsName)) return false;
    return (await this.aside()).includes(this.layout.rowsName);
  }

  /** The tables of a reindex: every one that is marked and there, but the one that counts. */
  async aside(): Promise<string[]> {
    if (!existsSync(join(this.dir, "ledger.db"))) return [];
    const marked = (await this.bare()).facts(BESIDE);
    if (!marked.length) return [];
    const current = (await this.recorded())?.table;
    const there = await this.documentTables();
    return marked.filter((name) => name !== current && there.includes(name));
  }

  /** The table's number of commits, which says whether anything was written since. */
  async written(): Promise<number> {
    const t = await this.table(this.layout.rowsName, "read");
    return t ? t.version() : 0;
  }

  /** The number of documents, of every collection. */
  async documents(): Promise<number> {
    const t = await this.table(this.layout.rowsName, "read");
    return t ? t.countRows("_row = 'document'") : 0;
  }

  async recordEmbedders(records: EmbedderRecord[]): Promise<void> {
    return this.change((changes) => changes.put([embeddersRecord(records, Date.now())]));
  }

  /** Whether this collection has documents, and only in tables made for other embedders. */
  async heldByAnotherLayout(tree: string): Promise<boolean> {
    if (!(await this.guard("read"))) return false;
    checkDeadline();
    const names = await this.documentTables();
    const where = `_row = 'document' AND tree = ${sqlString(tree)}`;
    const holds = async (name: string) => {
      checkDeadline();
      const table = await this.table(name, "read");
      return ((await table?.countRows(where)) ?? 0) > 0;
    };
    const own = this.layout.rowsName;
    if (names.includes(own) && (await holds(own))) {
      this.settled.add(tree);
      return false;
    }
    const aside = await this.aside();
    // The table of a reindex can hold what this one lost since, and is no other index's.
    const others = aside.includes(own) ? names : names.filter((name) => !aside.includes(name));
    for (const name of others) if (name !== own && (await holds(name))) return true;
    return false;
  }

  async collections(): Promise<CollectionRecord[]> {
    if (!(await this.format())) return [];
    checkDeadline();
    const names = new Set(await (await this.connection()).tableNames());
    checkDeadline();
    // A store keeps one documents table per table layout (its embedders). A store
    // opened with a layout (an index's) counts only its own; one opened without (a listing
    // from a store spec) takes, per collection, the layout whose table was written last.
    const rows = DOCUMENTS;
    const own = this.layout.rowsName.slice(rows.length);
    const layouts =
      this.layout.spaces.length > 0
        ? [own]
        : [...names].flatMap((n) => (n.startsWith(rows) ? [n.slice(rows.length)] : []));
    const chosen = new Map<string, { at: number; record: CollectionRecord }>();
    for (const layout of layouts.sort()) {
      checkDeadline();
      if (!names.has(`${rows}${layout}`)) continue;
      const found = new Map<string, CollectionRecord>();
      const entry = (name: string): CollectionRecord => {
        let e = found.get(name);
        if (!e) found.set(name, (e = { name, documents: 0, builtFrom: null }));
        return e;
      };
      let at = 0;
      for (const kind of ["sources", "built"] as const) {
        checkDeadline();
        const name = `${rows}${layout}`;
        const t = names.has(name) ? await this.table(name, "read") : undefined;
        if (!t) continue;
        checkDeadline();
        for (const v of await t.listVersions()) {
          checkDeadline();
          at = Math.max(at, new Date(v.timestamp).getTime());
        }
        checkDeadline();
        const all = t.query().select(kind === "sources" ? ["tree"] : ["tree", "_record"]);
        const held = (await all
          .where(`_row = '${kind === "built" ? "built" : "document"}'`)
          .toArray()) as Record<string, unknown>[];
        for (const o of held) {
          checkDeadline();
          const e = entry(o.tree as string);
          if (kind === "sources") e.documents += 1;
          else e.builtFrom = toBuilt(o);
        }
      }
      for (const record of found.values()) {
        checkDeadline();
        const prior = chosen.get(record.name);
        if (!prior || at >= prior.at) chosen.set(record.name, { at, record });
      }
    }
    return [...chosen.values()]
      .map((c) => c.record)
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  }

  async clearBuiltFrom(tree: string): Promise<void> {
    await this.directBuild(tree);
    return this.change((changes) => changes.remove({ keys: [builtKey(tree)] }));
  }

  async recordBuiltFrom(tree: string, built: BuiltFrom): Promise<void> {
    await this.directBuild(tree);
    return this.change((changes) => changes.put([builtRecord(tree, built)]));
  }

  /** Every search asks for it twice, and it changes only with a build. */
  async builtFrom(tree: string): Promise<BuiltFrom | undefined> {
    const name = this.layout.rowsName;
    const t = await this.table(name, "read");
    checkDeadline();
    const _record = t && (await this.recordIn(name, t, builtKey(tree)));
    return _record === undefined ? undefined : toBuilt({ _record });
  }

  async sources(tree: string): Promise<SourceRow[]> {
    return this.readSources(`tree = ${sqlString(tree)}`);
  }

  async hasOthers(tree: string, origin: string, heardBy?: string): Promise<boolean> {
    const t = await this.table(this.layout.rowsName, "read");
    if (!t) return false;
    // Only a document's row has an origin.
    const [from, meta] = ["_origin", "_meta"];
    const where = [
      `tree = ${sqlString(tree)}`,
      `${from} != ${sqlString(origin)}`,
      ...(heardBy === undefined
        ? []
        : [
            `contains(${meta}, ${sqlString(HEARD)})`,
            `NOT ends_with(${meta}, ${sqlString(heardMark(heardBy))})`,
          ]),
    ].join(" AND ");
    checkDeadline();
    return (await t.query().where(where).select([from]).limit(1).toArray()).length > 0;
  }

  async sourcesByPaths(tree: string, paths: string[]): Promise<SourceRow[]> {
    return [...(await this.heldDocuments(tree, paths)).values()].map(({ source }) => source);
  }

  async *sourcePaths(tree: string, origin: string): AsyncIterable<string[]> {
    if (!(await this.table(this.layout.rowsName, "read"))) return;
    yield* this.paths(
      this.layout.rowsName,
      `tree = ${sqlString(tree)} AND _origin = ${sqlString(origin)}`,
    );
  }

  protected async *paths(name: string, where: string): AsyncIterable<string[]> {
    const pages = this.pathPages(name, where);
    try {
      while (true) {
        const page = await pages.next();
        if (page.done) return;
        yield page.value;
      }
    } finally {
      void pages.return().catch(() => {});
    }
  }

  private async *pathPages(name: string, where: string) {
    const t = await this.table(name, "read");
    if (!t) return;
    const query = t.query().select(["path"]).where(where);
    for await (const batch of query) {
      const paths = batch.getChild("path");
      if (!paths) continue;
      for (let i = 0; i < paths.length; i += 256) {
        yield Array.from(paths.slice(i, i + 256)) as string[];
      }
    }
  }

  private async readSources(where: string): Promise<SourceRow[]> {
    // Without a rows table its sources describe nothing that exists.
    const rows = await this.table(this.layout.rowsName, "read");
    if (!rows) return [];
    checkDeadline();
    const held = rows.query().where(`_row = 'document' AND ${where}`).select(SOURCE_COLUMNS);
    return (await held.toArray()).map(toSource);
  }

  async putSources(rows: SourceRow[]): Promise<void> {
    return this.change((changes) => changes.put(rows.map(documentRecord)));
  }

  async removeSources(tree: string, paths: string[]): Promise<void> {
    // An origin reset can reach a document here without ever seeing a part.
    return this.remove(paths.map((path) => documentKey(tree, path)));
  }
}
