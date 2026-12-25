/**
 * Writes the corpus into an index folder as LanceDB rows, with no indexer: it makes each row's
 * vectors itself and appends the rows, a few thousand documents at a time. The columns, keys and
 * hashes are the store's own, so a server reads the folder as one that it wrote.
 */
import * as lancedb from "@lancedb/lancedb";
import { arrowTable } from "../../src/arrow-table.ts";
import { type CacheRecord, documentRecord } from "../../src/documents-table.ts";
import { cacheKey, type Embedder, indexedInputs } from "../../src/embedder.ts";
import {
  embedderRecord,
  metaSuffix,
  modalityOf,
  rowKey,
  TEXT_VIEW,
  VECTOR_TAG,
  viewKey,
} from "../../src/indexer.ts";
import { tableLayout } from "../../src/lance-store/layout.ts";
import { partRecord } from "../../src/lance-store/rows.ts";
import { LanceStore } from "../../src/lance-store.ts";
import { passageInput } from "../../src/passages.ts";
import {
  documentInput,
  documentMeta,
  documentText,
  type LoadedView,
  originOf,
  type Source,
  type SourceDocument,
  sha256Hex,
  viewKind,
  viewSha256,
} from "../../src/source.ts";
import type { Fields, Row, SourceRow } from "../../src/store.ts";

/** A row without its vectors, and what they are made of. */
interface Part {
  row: Row;
  input: "text" | "image" | "audio";
  /** What a text is embedded and found by beside its own words, or "". */
  label: string;
  content: string | Uint8Array;
}

/** The rows of a document: one for each view, and one for its own title and fields. */
function partsOf(
  tree: string,
  origin: string,
  item: SourceDocument,
  sha256: string,
  views: LoadedView[],
  fields: Fields,
): Part[] {
  const { id, uri, path } = item;
  const text = documentText(item, fields);
  const own = {
    tree,
    id,
    uri,
    path,
    fields: item.fields as Row["fields"],
    provenance: { origin },
  };
  const parts = views.map((view): Part => {
    const input = modalityOf(viewKind(view)) as Part["input"];
    const said = input === "text" ? view.text! : text;
    const label = input === "text" ? (view.context ?? String(item.fields!.title)) : "";
    const row: Row = {
      ...own,
      key: viewKey({ tree, path, view: view.view }),
      view: view.view,
      viewKind: viewKind(view),
      sha256: input === "text" ? sha256 : viewSha256(view),
      text: said,
      vectors: {},
      ...(label && { searchText: `${label}\n${said}` }),
      ...(view.anchor && { anchor: view.anchor }),
    };
    return { row, input, label, content: input === "text" ? said : (view.image ?? view.audio)! };
  });
  const row: Row = {
    ...own,
    key: rowKey(tree, path, TEXT_VIEW),
    view: views[0]!.view,
    viewKind: "text",
    sha256,
    text,
    vectors: {},
  };
  return [...parts, { row, input: "text", label: "", content: documentInput(item, fields, views) }];
}

/** Gives the parts their vectors in every space, and returns what the vector cache holds of them. */
async function embed(tree: string, spaces: Embedder[], parts: Part[]): Promise<CacheRecord[]> {
  const cached: CacheRecord[] = [];
  for (const space of spaces) {
    const model = space.passageModel;
    for (const input of indexedInputs(space, spaces)) {
      const wanted = new Map<string, { content: Part["content"]; rows: Row[] }>();
      for (const part of parts) {
        if (part.input !== input) continue;
        const content =
          model && typeof part.content === "string"
            ? passageInput(model, part.label, part.content)
            : part.content;
        const sha256 = sha256Hex(content);
        const same = wanted.get(sha256);
        if (same) same.rows.push(part.row);
        else wanted.set(sha256, { content, rows: [part.row] });
      }
      if (!wanted.size) continue;
      const contents = [...wanted.values()].map(({ content }) => content);
      const vectors =
        input === "text"
          ? await space.embedTexts(contents as string[])
          : input === "image"
            ? await space.embedImages!(contents as Uint8Array[])
            : await space.embedAudio!(contents as Uint8Array[]);
      for (const [i, [sha256, { rows }]] of [...wanted].entries()) {
        const vec = vectors[i]!;
        for (const row of rows) row.vectors[space.id] = vec;
        cached.push({ sha256, view: VECTOR_TAG[input], embedder: cacheKey(tree, space), vec });
      }
    }
  }
  return cached;
}

/** The tables of a new folder, which only this process writes. */
export class DirectWriter {
  private readonly db: lancedb.Connection;
  private readonly rows: lancedb.Table;
  private readonly spaces: Embedder[];
  private readonly fields: Fields;
  private vectors: lancedb.Table | undefined;
  private readonly store: LanceStore;
  /** The start of the hash of each content whose vector the cache holds, by its embedder. */
  private readonly cached = new Map<string, Set<number>>();

  private constructor(o: {
    db: lancedb.Connection;
    rows: lancedb.Table;
    store: LanceStore;
    spaces: Embedder[];
    fields: Fields;
  }) {
    this.db = o.db;
    this.rows = o.rows;
    this.store = o.store;
    this.spaces = o.spaces;
    this.fields = o.fields;
  }

  /** Makes the folder's tables, with the records of its embedders and of these collections. */
  static async create(dir: string, spaces: Embedder[], fields: Fields, trees: string[]) {
    const store = await LanceStore.open(dir, { embedders: spaces, fields });
    await store.batch(async () => {
      await store.recordEmbedders(spaces.map(embedderRecord));
      for (const tree of trees)
        await store.recordBuiltFrom(tree, { head: "", at: new Date().toISOString() });
    });
    const db = await lancedb.connect(dir);
    const { rowsName } = tableLayout({ embedders: spaces, fields });
    return new DirectWriter({ db, rows: await db.openTable(rowsName), store, spaces, fields });
  }

  /** Appends the documents that a source lists to a collection. */
  async append(tree: string, source: Source): Promise<void> {
    const { fields, spaces } = this;
    const origin = originOf(source);
    const documents: SourceRow[] = [];
    const parts: Part[] = [];
    for (const item of await source.list()) {
      const { bytes, sha256 = sha256Hex(bytes), views } = await source.load(item);
      const meta = documentMeta(item, fields) + metaSuffix(views, {});
      documents.push({ tree, path: item.path, origin, version: item.version, sha256, meta });
      parts.push(...partsOf(tree, origin, item, sha256, views, fields));
    }
    const cached = (await embed(tree, spaces, parts)).filter((record) => this.fresh(record));
    const layout = tableLayout({ embedders: spaces, fields });
    // They are all of the folder's first save.
    const records = [
      ...parts.map(({ row }) => partRecord(row, layout)),
      ...documents.map(documentRecord),
    ].map((record) => ({ ...record, _seq: 1 }));
    await this.add(this.rows, records);
    if (this.vectors) await this.add(this.vectors, cached);
    else if (cached.length) {
      // The store makes the table with its first rows.
      for (const [embedder, vectors] of Map.groupBy(cached, (record) => record.embedder))
        await this.store.cacheVectors(embedder, vectors);
      this.vectors = await this.db.openTable("vectors");
    }
  }

  /** Whether the cache does not hold this content yet. */
  private fresh({ embedder, sha256 }: CacheRecord): boolean {
    const known = this.cached.get(embedder) ?? new Set();
    this.cached.set(embedder, known);
    // As many digits as a number holds exactly.
    const start = Number.parseInt(sha256.slice(0, 13), 16);
    if (known.has(start)) return false;
    known.add(start);
    return true;
  }

  private async add(table: lancedb.Table, records: Record<string, unknown>[]) {
    if (!records.length) return;
    const schema = await table.schema();
    const blank = Object.fromEntries(schema.fields.map(({ name }) => [name, null]));
    const whole = records.map((record) => ({ ...blank, ...record }));
    await table.add(await arrowTable(lancedb, whole, schema));
  }

  /** Builds the search indexes over all that was appended. */
  async index(): Promise<void> {
    await this.store.optimize();
  }

  close() {
    this.db.close();
    this.store.close();
  }
}
