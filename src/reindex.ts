/**
 * A change of embedders without a stop. A job fills a second documents table beside the one that
 * searches read: it embeds what the index holds with the next set of embedders, without the step
 * lock, and writes it under it, and compares again until nothing differs. Then one commit makes
 * the new table the one that counts. The table before is kept as it is for the way back.
 *
 * What was embedded from text is made again from the text the index holds. A picture, a sound or a
 * video is not in the index: its vector comes from the save that brought it, when that was made
 * during the build, or is made from the blob source, waiting files or the collection source.
 * A document without one is `missing`.
 */
import { randomUUID } from "node:crypto";
import { setImmediate, setTimeout as sleep } from "node:timers/promises";
import { reindexMedia } from "./local/reindex-media.ts";
import type { Source } from "./source.ts";
import type { BlobSource } from "./blob-source.ts";
import { storeCanaries } from "./canary.ts";
import { wrapMarkdown } from "./canonical.ts";
import type { IngestJobStatus } from "./contract/jobs.ts";
import type { ReindexStatus } from "./contract/reindex.ts";
import { checkDeadline, endedBy, finishChanges } from "./deadline.ts";
import {
  cacheKey,
  type Embedder,
  type EmbedderInput,
  embedderKey,
  indexedInputs,
  passageModelOf,
} from "./embedder.ts";
import { GroveIndexError } from "./errors.ts";
import {
  embedderRecord,
  embedPieces,
  fitted,
  isDocumentTextRow,
  missingBy,
  modalityOf,
  type Piece,
  rowKey,
  sourceBatches,
  TEXT_VIEW,
  VECTOR_TAG,
  vecKey,
  wantedBy,
} from "./indexer.ts";
import {
  type LanceStore,
  pagesOf,
  SEGMENT,
  type Stamped,
  type TableLayout,
} from "./lance-store.ts";
import type { Ledger, Mark } from "./ledger.ts";
import { tryLock } from "./ledger-lock.ts";
import { passages } from "./passages.ts";
import { plainWords } from "./portable.ts";
import { joinText } from "./search-page.ts";
import { type Anchor, sha256Hex, type ViewKind } from "./source.ts";
import { type StagedWrites, stagedStore } from "./staged-store.ts";
import { type CachedVector, VECTOR_COLUMN_PREFIX } from "./store.ts";
import { operate, Operation } from "./telemetry.ts";

type Held = Record<string, unknown>;

/** The documents read, embedded and written at once. */
const BATCH = 32;
/** How often the job looks for new saves once nothing else is left to do. */
const LOOK_MS = 1000;
/** The longest pause after a failure. */
const RETRY_MS = 60_000;
/** How long new saves are held back at most while the last ones are taken over. */
const CALM_MS = 30_000;

/** Saves are held back once what was written meanwhile takes less than this to catch up with. */
const CATCH_UP_MS = 3_000;
/** The new documents that searches compare one by one before the new table's indexes take them in. */
const UNINDEXED = 1000;
const present = (v: unknown) => v !== null && v !== undefined;
const shown = ({ id, revision }: { id: string; revision: string }) => ({ id, revision });
const anchorOf = (record: Held) =>
  record.viewAnchor ? (JSON.parse(record.viewAnchor as string) as Anchor) : undefined;

const textOf = (record: Held) => (record.text as string | null) ?? "";

/** Whether a record is a document's own text, not a view of it. */
const isOwn = (record: Held) =>
  !record.view || isDocumentTextRow(record as { key: string; tree: string; path: string });

const plainIn = (markdown: string) =>
  passages(wrapMarkdown(markdown), [])
    .map(({ plain }) => plain)
    .join("\n\n");

/** What a record's text is embedded as: the plain text of a passage's Markdown. */
const plainOf = (record: Held): string =>
  isOwn(record) || record.viewKind !== "text" ? textOf(record) : plainIn(textOf(record));

/** A document's passages, in reading order. */
const passagesOf = (rows: Held[], own?: Held) =>
  rows
    .filter(
      (row) =>
        row._row === "part" && row !== own && modalityOf(row.viewKind as ViewKind) === "text",
    )
    .sort((a, b) => String(a.key).localeCompare(String(b.key), "en", { numeric: true }));

/** The text that passages were cut from: what two neighbours share is in it once. */
const joinedOf = (parts: Held[]) =>
  joinText(parts.map((row) => ({ ...row, anchor: anchorOf(row) })) as never, true).text;

/** The passages of a document whose own text is `own`, when they hold all of that. */
function holdingAll(own: Held, rows: Held[]): Held[] | undefined {
  const parts = passagesOf(rows, own);
  if (!parts.length) return undefined;
  const text = plainWords(textOf(own));
  const all = [parts.map(textOf).join("\n"), joinedOf(parts)];
  return all.some((joined) => plainWords(joined) === text) ? parts : undefined;
}

/**
 * The row of a document's whole text, for embedders that have it beside the passages. A passage
 * model takes the passages alone, so an index with one does not hold it.
 */
function ownOf(rows: Held[]): Held | undefined {
  const parts = passagesOf(rows);
  if (!parts.length || parts.some(isOwn)) return undefined;
  const text = joinedOf(parts);
  const [first] = parts;
  return {
    ...Object.fromEntries(
      Object.entries(first!).filter(([column]) => !column.startsWith(VECTOR_COLUMN_PREFIX)),
    ),
    key: rowKey(first!.tree as string, first!.path as string, TEXT_VIEW),
    viewKind: "text",
    viewAnchor: null,
    text,
    _searchText: plainWords(text) || null,
  };
}

/** The title and headings a held passage was embedded with. The index keeps them as plain words. */
function labelOf(record: Held): string {
  if (record.metadata) {
    const stored = JSON.parse(record.metadata as string);
    if (Array.isArray(stored) && typeof stored[2] === "string") return stored[2];
  }
  const words = (record._searchText as string | null) ?? "";
  const text = plainWords(textOf(record));
  if (words === text || !words.endsWith(text)) return "";
  const kept = words.slice(0, words.length - text.length).trim();
  const anchor = anchorOf(record);
  const path = anchor && "section" in anchor ? anchor.section : [];
  const titles = [record.title, record.name, String(record.path).split("/").at(-1)];
  return (
    titles
      .filter((title) => typeof title === "string")
      .flatMap((title) => [[title, ...path], path[0] === title ? path : []])
      .concat([path])
      .map((labels) => labels.join(" › "))
      .find((label) => plainWords(label) === kept) ?? kept
  );
}

function pieceOf(record: Held): Piece {
  const kind = record.viewKind as ViewKind;
  const modality = modalityOf(kind);
  const anchor = anchorOf(record);
  const piece = {
    view: record.view as string,
    keyView: record.key as string,
    kind,
    modality,
    text: textOf(record),
    ...(anchor && { anchor }),
  };
  if (modality === "text") {
    const content = plainOf(record);
    return {
      ...piece,
      sha256: sha256Hex(content),
      content,
      context: labelOf(record),
      ...(content !== piece.text && { markdown: true as const }),
    };
  }
  return { ...piece, sha256: record.sha256 as string };
}

/** Does the work with the step lock of the store held. */
export const locked = async <T>(
  store: LanceStore,
  work: () => Promise<T>,
  signal?: AbortSignal,
) => {
  const held = await store.hold(signal ? { signal } : {});
  try {
    return await work();
  } finally {
    await held.release();
  }
};

/** A view of the store for work without the step lock. Only what a vendor job made is written through it. */
const aheadOf = (store: LanceStore) => stagedStore(store, (write) => locked(store, write));

/** Documents of the index as the next embedders take them: text is cut again only where it is too long for them. */
export class Remake {
  readonly folderPaths = new Set<string>();
  private readonly parts: { record: Held; pieces: Piece[] }[] = [];
  /** The rows that go over as they are. */
  private readonly plain: Held[] = [];
  private readonly store: LanceStore;
  private readonly next: Embedder[];
  /** The spaces that the index has now too: their vectors go over. */
  private readonly same: Embedder[];
  private readonly recordOf = new Map<Piece, Held>();
  /** The vectors that were paid for, by embedder key and then content. */
  private made: StagedWrites["vectors"] = new Map();

  private constructor(store: LanceStore, next: Embedder[], same: Embedder[]) {
    this.store = store;
    this.next = next;
    this.same = same;
  }

  static async of(
    store: LanceStore,
    tree: string,
    paths: string[],
    next: Embedder[],
    blobs?: BlobSource,
    source?: Source,
    { submitted = false, deferMedia = false }: { submitted?: boolean; deferMedia?: boolean } = {},
  ): Promise<Remake> {
    const recorded = new Set((await store.embedders()).map((r) => `${r.id}@${r.revision}`));
    const same = submitted ? [] : next.filter((space) => recorded.has(embedderKey(space)));
    const made = new Remake(store, next, same);
    const model = passageModelOf(next);
    const ids = same.map(({ id }) => id);
    const rows = await store.rowsOf(tree, paths, ids);
    const byPath = Map.groupBy(rows, (row) => row.path);
    if (!model && !submitted)
      for (const held of byPath.values()) {
        const own = ownOf(held);
        if (own) rows.push(own);
      }
    for (const record of rows) {
      checkDeadline();
      const own = record._row === "part" && record.viewKind === "text" && isOwn(record);
      const whole = own ? holdingAll(record, byPath.get(record.path)!) : undefined;
      // A passage model takes the passages alone, and any other the text they hold as well.
      if (whole && model && !submitted) continue;
      if (record._origin === "folder") made.folderPaths.add(record.path as string);
      if (record._row !== "part") made.plain.push(record);
      else if (SEGMENT.test(record.key as string)) {
        // A part that a space's job cut of a clip is that space's alone.
        if (!deferMedia && ids.some((id) => present(record[store.columnOf(id)])))
          made.plain.push(record);
      } else {
        const piece = pieceOf(record);
        if (deferMedia && piece.modality !== "text") {
          // A folder sync supplies fresh media. Leave the view for missing-media detection.
          made.plain.push(
            Object.fromEntries(
              Object.entries(record).filter(([key]) => !key.startsWith(VECTOR_COLUMN_PREFIX)),
            ),
          );
          continue;
        }
        if (piece.modality !== "text")
          piece.read = () =>
            reindexMedia(store, tree, record.path as string, piece.sha256, blobs, source);
        if (whole) {
          const words = plainWords(whole.map(textOf).join("\n"));
          piece.content =
            words === plainWords(piece.text)
              ? whole.map(plainOf).join("\n\n")
              : plainIn(piece.text);
          piece.sha256 = sha256Hex(piece.content);
        }
        // Counting the tokens of a long document takes seconds, during which others want answers.
        if (model && piece.modality === "text") await setImmediate();
        const pieces = model ? fitted(model, piece, () => piece.context!) : [piece];
        for (const one of pieces) made.recordOf.set(one, record);
        made.parts.push({ record, pieces });
      }
    }
    return made;
  }

  /** Whether the vector of a piece goes over, or never was. */
  readonly skip = (space: Embedder, piece: Piece): boolean => {
    if (!this.same.includes(space)) return false;
    if (piece.modality !== "text") return true;
    const record = this.recordOf.get(piece)!;
    const whole = piece.keyView === record.key && piece.text === (record.text ?? "");
    return whole && present(record[this.store.columnOf(space.id)]);
  };

  get pieces(): Piece[] {
    return this.parts.flatMap(({ pieces }) => pieces);
  }

  /** The pieces of each document, by its path. */
  get documents(): Map<string, Piece[]> {
    const found = new Map<string, Piece[]>();
    for (const { record, pieces } of this.parts) {
      const path = record.path as string;
      const all = found.get(path) ?? [];
      found.set(path, all);
      for (const piece of pieces) all.push(piece);
    }
    return found;
  }

  /** The vectors that were paid for these documents, by embedder key, for the cache. */
  paid(tree: string, documents: Stamped[]): Map<string, CachedVector[]> {
    const all = this.documents;
    const pieces = documents.flatMap(({ path }) => all.get(path) ?? []);
    return new Map(
      this.next.flatMap((space) => {
        const key = cacheKey(tree, space);
        const made = this.made.get(key);
        const vectors = [...(made ? wantedBy(space, this.next, pieces, this.skip).keys() : [])]
          .map((of) => made!.get(of))
          .filter((vector) => vector !== undefined);
        return vectors.length ? [[key, vectors]] : [];
      }),
    );
  }

  /** The rows for the next table, with every vector that can be made. `spare` was paid for before. */
  async records(tree: string, spare: StagedWrites["vectors"] = new Map()): Promise<Held[]> {
    const { store, next } = this;
    const { store: ahead, staged } = aheadOf(store);
    for (const [key, vectors] of spare) await ahead.cacheVectors(key, [...vectors.values()]);
    const { asked, bySpace, fresh } = await embedPieces(
      { store: ahead, tree, embedders: next },
      this.pieces,
      { embeddedImages: 0, embeddedTexts: 0, embeddedAudio: 0, embeddedVideo: 0 },
      new Map(),
      this.skip,
    );
    for (const [key, vectors] of fresh) await ahead.cacheVectors(key, vectors);
    this.made = staged.vectors;
    const kept = new Set(this.same.map(({ id }) => store.columnOf(id)));
    const bare = (record: Held) =>
      Object.fromEntries(Object.entries(record).filter(([column]) => !kept.has(column)));
    const rows = [...this.plain];
    for (const { record, pieces } of this.parts)
      for (const piece of pieces) {
        const own: Held = {
          ...bare(record),
          ...(pieces.length > 1 && {
            key: piece.keyView,
            text: piece.text,
            _searchText:
              plainWords(piece.context ? `${piece.context}\n${piece.text}` : piece.text) || null,
          }),
        };
        const row = { ...own };
        rows.push(row);
        asked.forEach(({ space, segmented }, n) => {
          if (!indexedInputs(space, next).includes(piece.modality)) return;
          const column = store.columnOf(space.id);
          if (this.skip(space, piece)) {
            row[column] = record[column];
            return;
          }
          const passage = space.passageModel && piece.passage;
          const key = vecKey(passage ? passage.sha256 : piece.sha256, VECTOR_TAG[piece.modality]);
          row[column] = bySpace.get(space.id)?.get(key) ?? null;
          const base = piece.anchor && "startS" in piece.anchor ? piece.anchor.startS : 0;
          segmented.get(key)?.forEach(({ startS, endS, vector }, i) =>
            rows.push({
              ...own,
              key: `${piece.keyView}#s${n}.${i}`,
              view: `${piece.view}#s${n}.${i}`,
              viewAnchor:
                startS !== undefined && endS !== undefined
                  ? JSON.stringify({ startS: base + startS, endS: base + endS })
                  : null,
              [column]: vector,
            }),
          );
        });
      }
    return rows;
  }
}

/** What one document still needs of the next embedders. */
export interface Unfilled {
  of: Stamped;
  /** What must be embedded. What a cache holds is not among it. */
  wanted: {
    key: string;
    space: string;
    modality: EmbedderInput;
    content?: Uint8Array | string;
    seconds?: number;
    pixels?: number;
  }[];
  /** Some of its media has neither a cached vector nor readable bytes. */
  missing?: "media";
}

/** The documents that a table for `next` lacks, a page at a time, with what each would embed. Embeds nothing. */
export async function* unfilled(store: LanceStore, next: Embedder[]): AsyncIterable<Unfilled[]> {
  const blobs = store.reindex?.blobs;
  const { lacking } = await store.differences(store.layoutOf(next).rowsName);
  for (const [tree, group] of Map.groupBy(lacking, (of) => of.tree))
    for (let i = 0; i < group.length; i += BATCH) {
      const page: Unfilled[] = [];
      const batch = group.slice(i, i + BATCH);
      const paths = batch.map(({ path }) => path);
      const made = await Remake.of(store, tree, paths, next, blobs, store.reindex?.sourceFor(tree));
      const asked = await missingBy(store, tree, next, made.pieces, made.skip);
      const pieces = made.documents;
      for (const of of batch) {
        const document: Unfilled = { of, wanted: [] };
        const parts = pieces.get(of.path) ?? [];
        if (
          store.reindex?.folderBuild(tree) &&
          !made.folderPaths.has(of.path) &&
          parts.some(
            (p) =>
              p.modality !== "text" &&
              next.some((s) => indexedInputs(s, next).includes(p.modality)),
          )
        )
          document.missing = "media";
        for (const { space, cached, segmented, submitted } of asked) {
          const wanted = wantedBy(space, next, parts, made.skip);
          for (const [key, { modality, content, reads, seconds, pixels }] of wanted) {
            if (cached.has(key) || segmented.has(key) || submitted.has(key)) continue;
            if (
              content === undefined &&
              !(store.reindex?.folderBuild(tree) && made.folderPaths.has(of.path)) &&
              !(await reads?.[0]?.())
            )
              document.missing = "media";
            else
              document.wanted.push({
                key,
                space: space.id,
                modality,
                ...(content !== undefined && { content }),
                ...(seconds !== undefined && { seconds }),
                ...(pixels !== undefined && { pixels }),
              });
          }
        }
        page.push(document);
      }
      yield page;
    }
}

/** The way back already has its table and needs room to write it again at most. */
export async function neededBytes(store: LanceStore, layout: TableLayout, back: boolean) {
  return (await store.besideBytes(layout)) / (back ? 2 : 1);
}

/** What the ledger keeps of the job. */
export interface ReindexDetails {
  reindex: {
    to: { id: string; revision: string }[];
    table: string;
    /** Until it has switched, or was cancelled. */
    open: boolean;
    /** It goes back to the table that was kept. */
    back?: true;
    /** Disk edits that require the incoming models still need a sync. */
    syncPending?: boolean;
    /** It switches with documents missing. */
    anyway?: true;
  };
}

/** How the two tables compare. */
interface Look {
  lacking: number;
  /** The documents without a vector for some of their media, by collection. */
  missing: Map<string, Set<string>>;
  at: number;
  tookMs: number;
}

export interface ReindexOptions {
  store: LanceStore;
  /** The collection the job is shown under. */
  collection: string;
  current: Embedder[];
  /** The other set of embedders that the settings name. */
  next?: Embedder[];
  blobs?: BlobSource;
  source?: Source;
  /** Returns the release function, or nothing if the drain timed out and saves resumed. */
  calm: (limitMs: number) => Promise<(() => void) | undefined>;
  /** Has the program serve the table that counts now. */
  switched: () => Promise<void>;
  /** The foreground caller owns the reindex lock across rounds. */
  folder?: {
    deferred: Set<string>;
    sync(switched: boolean): Promise<number>;
    progress(done: number, documents: number): void;
  };
  onStep?: (job: string, op: Operation) => void;
}

interface Job {
  job: string;
  control?: "paused" | "cancelled";
  open: boolean;
  table: string;
  back?: true;
  syncPending?: boolean;
  anyway?: true;
}

const refused = (message: string, hint: string) =>
  new GroveIndexError("conflict", message, { hint });

/** The change of embedders of one folder, in the program that serves it. */
export class Reindex {
  sourceFor(tree: string) {
    return tree === this.o.collection ? this.o.source : undefined;
  }

  readonly blobs?: BlobSource;
  private readonly o: ReindexOptions;
  private readonly store: LanceStore;
  private readonly layout?: TableLayout;
  private running?: Promise<void>;
  private blocked?: { code: string; message: string };
  private looked?: Look;
  /** The commit of the serving table up to which everything that can be made is there. */
  private filled?: number;
  /** The job that all of this is of. */
  private worked?: string;
  /** What the ledger said when the tables were last compared. Without it all of both is. */
  private mark?: Mark;
  /**
   * The documents whose media the job found missing. Only its rounds change this, as they look
   * again only at what was written since: `looked` is what the status says, and can be older.
   */
  private known: Look["missing"] = new Map();
  /** The documents written since their media was last looked for. Without it all of them are looked at. */
  private unchecked?: Map<string, string[]>;
  /** The new table's search indexes have all its rows, but for `unindexed` documents. */
  private indexed = false;
  private unindexed = 0;
  private canaries = false;
  /**
   * What was paid for documents that were changed before it was written. Their next round uses it.
   * No file holds it, as an erasure of such a document does not find it.
   */
  private spare: StagedWrites["vectors"] = new Map();
  /** Whether a build goes on in this program. */
  building = false;
  private held?: { release: () => void; until: number };
  private readonly stopping = new AbortController();
  private wakeup = Promise.withResolvers<void>();
  private woken = false;
  /** Documents sent again since they were found missing. What they lack still, no sync can bring. */
  private readonly resent = new Set<string>();
  /** When a save tries the next embedders again after they failed. */
  private savesAfter = 0;

  constructor(o: ReindexOptions) {
    this.o = o;
    this.store = o.store;
    this.blobs = o.blobs;
    this.layout = o.next && o.store.layoutOf(o.next);
  }

  get next(): Embedder[] {
    return this.o.next ?? [];
  }

  private async job(): Promise<Job | undefined> {
    const found = (await this.store.ledger())?.reindexing<ReindexDetails>();
    if (!found) return undefined;
    const { job, control, details } = found;
    const { open, table, back, anyway } = details.reindex;
    return {
      job,
      open,
      table,
      ...(control && { control }),
      ...(back && { back }),
      ...(anyway && { anyway }),
      ...(details.reindex.syncPending && { syncPending: true }),
    };
  }

  private note(ledger: Ledger, change: Partial<ReindexDetails["reindex"]>) {
    const found = ledger.reindexing<ReindexDetails>()!;
    ledger.describe(found.job, { reindex: { ...found.details.reindex, ...change } });
  }

  /** The next embedders, while a build goes on: a save embeds its media for them as well. */
  forSaves(): Embedder[] | undefined {
    return this.building && Date.now() >= this.savesAfter ? this.o.next : undefined;
  }

  /** The next embedders failed for a save, which stands without them. */
  failedSave() {
    this.savesAfter = Date.now() + RETRY_MS;
  }

  /** A new CLI process has no in-memory comparison after an explicit switch. */
  async receiveMissing(paths?: string[]): Promise<boolean> {
    const job = await this.job();
    if (
      !job ||
      job.table !== this.store.layout.rowsName ||
      (!job.syncPending && (job.open || !job.anyway))
    )
      return false;
    return this.requestMissing(paths);
  }

  async requestMissing(paths?: string[]): Promise<boolean> {
    const tree = this.o.collection;
    const missing = new Set<string>();
    for (const page of paths ? pagesOf(new Map([[tree, paths]])) : [undefined]) {
      const rows = await this.store.withoutVector(
        this.store.layout.rowsName,
        this.takes(this.o.current),
        page,
      );
      for (const row of rows.values()) if (row.tree === tree) missing.add(row.path);
    }
    if (!missing.size) return false;
    this.looked = { lacking: 0, missing: new Map([[tree, missing]]), at: Date.now(), tookMs: 0 };
    return true;
  }

  /** The documents of a collection that a sync has to send again for their media. */
  wanted(tree: string): Set<string> {
    const missing = this.looked?.missing.get(tree) ?? [];
    return new Set([...missing].filter((path) => !this.resent.has(`${tree}\0${path}`)));
  }

  /** These documents were saved with all that the embedders make of their media. */
  sent(tree: string, paths: string[]) {
    const missing = this.looked?.missing.get(tree);
    for (const path of paths) if (missing?.has(path)) this.resent.add(`${tree}\0${path}`);
  }

  /** Starts the job that builds the other table, or that catches up the kept one, and switches to it. */
  async start(back = false): Promise<ReindexStatus> {
    const { store, layout } = this;
    const { next, collection } = this.o;
    if (!next || !layout)
      throw new GroveIndexError("invalid_input", "The server's settings name no other embedder.", {
        hint: "Set GROVEINDEX_NEXT_EMBEDDER, or start the server with --next-embedder.",
      });
    if ((await this.job())?.open) {
      this.drive();
      return this.status();
    }
    const aside = await store.aside();
    if (back && !aside.length)
      throw refused(
        "No earlier table is kept, so there is nothing to go back to.",
        "Nothing is needed.",
      );
    if (back && !aside.includes(layout.rowsName))
      throw new GroveIndexError(
        "invalid_input",
        "The table that is kept was made with other embedders than the ones the settings name.",
        {
          hint: this.o.folder
            ? "Give gidx reindex --back the embedder options from before the change."
            : "Set GROVEINDEX_NEXT_EMBEDDER to the embedder from before the change.",
        },
      );
    if (!back && aside.length)
      throw refused(
        "The last change of embedders is not finished: its earlier table is still kept.",
        "Drop that table with `gidx reindex --finish`, or go back to it with `--back`.",
      );
    const disk = await store.disk(false);
    const required = await neededBytes(store, layout, back);
    if (disk && disk.freeBytes < required)
      throw new GroveIndexError("disk_full", "The disk has no room for a second table.", {
        hint: "Give the index a larger disk, then start again.",
        details: { neededBytes: required, freeBytes: disk.freeBytes },
      });
    await locked(store, async () => {
      if ((await this.job())?.open) return;
      const ledger = await store.ledger(true);
      const details: ReindexDetails = {
        reindex: {
          to: next.map(shown),
          table: layout.rowsName,
          open: true,
          ...(back && { back }),
        },
      };
      ledger.queue({ job: randomUUID(), collection, documents: [], details });
      await store.markBeside(layout);
    });
    this.afresh();
    await store.copy?.confirmed();
    this.drive();
    return this.status();
  }

  /** Forgets what was found for another job, whose table is gone. */
  private afresh(job?: string) {
    this.worked = job;
    this.looked = this.filled = this.mark = this.unchecked = undefined;
    this.known = new Map();
    this.indexed = false;
    this.spare = new Map();
  }

  /** Has the job switch although media is missing. */
  async anyway(): Promise<ReindexStatus> {
    if (!(await this.job())?.open)
      throw refused("No change of embedders is being built.", "Start one: `gidx reindex --start`.");
    this.note(await this.store.ledger(true), { anyway: true });
    await this.store.copy?.confirmed();
    this.drive();
    return this.status();
  }

  /** Drops the table that no longer counts. */
  async finish(): Promise<ReindexStatus> {
    const job = await this.job();
    if (job?.syncPending && job.table === this.store.layout.rowsName)
      throw refused(
        "Folder sync pending.",
        "Run gidx reindex --start with the same folder and target options to resume.",
      );
    if (job?.open)
      throw refused(
        "The other table is still being built.",
        this.o.folder
          ? "Use gidx reindex --cancel, or let the build end."
          : "Cancel its job, or let it end.",
      );
    await locked(this.store, () => this.store.dropBeside());
    this.looked = undefined;
    await this.store.copy?.confirmed();
    return this.status();
  }

  /** Pauses the job, lets it go on, or gives it up. A table that is new goes with it. */
  async control(action: "pause" | "resume" | "cancel"): Promise<void> {
    const { store } = this;
    await locked(store, async () => {
      const job = await this.job();
      // Once it has switched there is nothing to give up: the table before stays for the way back.
      if (!job?.open || (await store.counts(job.table))) return;
      const ledger = await store.ledger(true);
      ledger.steer(
        job.job,
        { pause: "paused", resume: null, cancel: "cancelled" }[action] as never,
      );
      if (action !== "cancel") return;
      this.building = false;
      this.note(ledger, { open: false });
      if (!job.back) await store.dropBeside();
      this.looked = undefined;
    });
    this.blocked = undefined;
    await store.copy?.confirmed();
    this.drive();
  }

  /** The job as `gidx job` shows it. */
  async jobStatus(id: string): Promise<IngestJobStatus | undefined> {
    const ledger = await this.store.ledger();
    const counts = ledger?.job(id);
    const details = counts?.details as Partial<ReindexDetails> | undefined;
    if (!counts || !details?.reindex) return undefined;
    const now = details.reindex.open ? await this.status() : undefined;
    return {
      job: id,
      collection: counts.collection,
      outcome: now
        ? now.state === "paused" && !now.blocked
          ? "paused"
          : "running"
        : counts.control === "cancelled"
          ? "cancelled"
          : "committed",
      total: now?.documents ?? 0,
      embedded: 0,
      committed: now?.done ?? 0,
      removed: 0,
      failed: 0,
      superseded: 0,
      cancelled: 0,
      embeddedImages: 0,
      embeddedTexts: 0,
      embeddedAudio: 0,
      embeddedVideo: 0,
      transcribedS: 0,
      errors: [],
      ...(now?.blocked && { blocked: now.blocked }),
    };
  }

  async pendingFolderSync() {
    const job = await this.job();
    if (!job?.syncPending || (!this.store.retired && job.table !== this.store.layout.rowsName))
      return;
    const documents = await this.store.documents();
    return {
      state: "switched" as const,
      from: (await this.store.embedders()).map(shown),
      documents,
      done: documents,
      syncPending: true,
    };
  }

  /** The process may have ended between switching the table and closing its job. */
  async recoverSwitch() {
    const job = await this.job();
    const { store } = this;
    if (job?.open && job.table === store.layout.rowsName && (await store.counts())) {
      this.note(await store.ledger(true), { open: false });
      job.open = false;
    }
    return job;
  }

  async syncSwitchedFolder() {
    const documents = await this.o.folder!.sync(true);
    this.note(await this.store.ledger(true), { syncPending: false });
    return documents;
  }

  private synced = false;
  private back = false;

  folderBuild(tree: string) {
    return tree === this.o.collection && !!this.o.folder && !this.back && !this.synced;
  }

  /** Run with the folder lock already held. A missing input ends this invocation. */
  async foreground(
    action: "start" | "back" | "switch",
    signal: AbortSignal,
  ): Promise<ReindexStatus> {
    const job = await this.job();
    if (job?.open && job.table !== this.layout?.rowsName)
      throw refused(
        "A build is under way for different embedders.",
        "Repeat the options of the build in progress.",
      );
    this.back = job?.open ? !!job.back : action === "back";
    // Like a server, back catches up indexed saves, not unindexed disk edits.
    this.synced = this.back;
    const initial = action === "switch" ? await this.anyway() : await this.start(this.back);
    if (!initial.job || initial.state === "paused") return initial;
    this.building = true;
    this.afresh(initial.job);
    this.o.folder!.progress(initial.done, initial.documents);
    const stop = () => {
      this.finishing = true;
    };
    signal.addEventListener("abort", stop);
    try {
      while (!signal.aborted) {
        const wait = await this.round();
        if (wait === undefined) {
          const documents =
            !this.back && this.o.folder?.deferred.size
              ? await this.syncSwitchedFolder()
              : await this.store.documents();
          return {
            state: "switched",
            from: this.next.map(shown),
            to: this.o.current.map(shown),
            documents,
            done: documents,
          };
        }
        if (wait && this.known.size && this.filled !== undefined && !(await this.job())?.anyway)
          break;
        if (wait) await sleep(wait);
        if (!(await this.goes())) break;
      }
      return this.status();
    } finally {
      signal.removeEventListener("abort", stop);
      this.calmed();
    }
  }

  /** Goes on with an open job, and learns what a finished one left missing. */
  drive() {
    if (this.o.folder) return;
    this.woken = true;
    this.wakeup.resolve();
    if (this.finishing || this.stopping.signal.aborted) return;
    this.running ??= finishChanges(() => endedBy(this.stopping.signal, () => this.run()))
      .catch(() => {})
      .finally(() => {
        this.calmed();
        this.running = undefined;
        if (this.woken) this.drive();
      });
  }

  private finishing = false;

  /** Let a paid batch reach the other table before the local caller closes both stores. */
  async stopAfterBatch(): Promise<void> {
    this.finishing = true;
    this.wakeup.resolve();
    await this.running;
    this.stopping.abort();
  }

  /** Ends after the write in progress. The job goes on with the next program. */
  async stop(): Promise<void> {
    this.stopping.abort();
    this.wakeup.resolve();
    await this.running;
  }

  private async run() {
    const { store, layout } = this;
    for (let failures = 0; !this.finishing && !this.stopping.signal.aborted; ) {
      this.woken = false;
      this.wakeup = Promise.withResolvers<void>();
      let wait = LOOK_MS;
      let working: { release(): void } | undefined;
      try {
        const job = await this.recoverSwitch();
        this.building = job?.open === true && job.table === layout?.rowsName;
        if (!job || !this.building) {
          if ((await store.aside()).length) await this.look(false);
          return;
        }
        if (job.control) return;
        if (job.job !== this.worked) this.afresh(job.job);
        working = tryLock(store.dir, "reindex");
        if (working) {
          const op = new Operation();
          const next = await operate(op, () => this.round());
          if (!next) this.o.onStep?.(job.job, op);
          if (next === undefined) return;
          wait = next;
          failures = 0;
          this.blocked = undefined;
        }
      } catch (error) {
        if (this.stopping.signal.aborted) return;
        void store.suspect(error);
        const { code, message } =
          error instanceof GroveIndexError
            ? error
            : { code: "unavailable", message: "The other table could not be written." };
        this.blocked = { code, message };
        // After the switch no save goes to this table any more: they wait for the other.
        if (!store.retired) this.calmed();
        wait = Math.min(RETRY_MS, 1000 * 2 ** failures++);
      } finally {
        working?.release();
      }
      if (this.finishing || this.woken || wait === 0) continue;
      const timer = setTimeout(this.wakeup.resolve, wait);
      timer.unref();
      await this.wakeup.promise;
      clearTimeout(timer);
    }
  }

  /** Lets the saves go on. */
  private calmed() {
    this.held?.release();
    this.held = undefined;
  }

  /** Whether the job is still to be worked on. */
  private async goes(): Promise<boolean> {
    if (this.stopping.signal.aborted) return false;
    const job = await this.job();
    return job?.open === true && !job.control && job.job === this.worked;
  }

  /**
   * Compares the tables and brings the other one up to this one. Answers when to look again, or
   * nothing once it has switched. Nothing is embedded while the step lock is held.
   */
  private async round(): Promise<number | undefined> {
    const { store } = this;
    const { signal } = this.stopping;
    const layout = this.layout!;
    const next = this.o.next!;
    if (!this.canaries) {
      const { store: staged, staged: made } = stagedStore(store, (write) => locked(store, write));
      await storeCanaries(staged, next);
      await locked(store, async () => {
        for (const [embedder, vectors] of made.vectors)
          await store.cacheVectors(embedder, [...vectors.values()]);
      });
      this.canaries = true;
    }
    // It switched, and what follows a switch failed.
    if (await store.counts(layout.rowsName)) return this.turn();
    const seen = await store.written();
    if (this.filled !== seen) {
      const whole = !this.mark;
      const began = performance.now();
      const ledger = await store.ledger(true);
      const { mark, written } = await locked(store, async () => ledger.since(this.mark), signal);
      const { lacking, over, total } = await store.differences(layout.rowsName, written);
      const documentsInIndex = this.o.folder && written ? await store.documents() : total;
      const looked: Look = {
        lacking: lacking.length,
        missing: this.unchecked ? this.known : (this.looked?.missing ?? this.known),
        at: Date.now(),
        tookMs: performance.now() - began,
      };
      this.looked = looked;
      const { spare } = this;
      this.spare = new Map();
      if (over.length)
        await locked(store, async () => {
          if (await this.goes()) await store.takeBeside(layout.rowsName, over);
        });
      for (const [tree, group] of Map.groupBy(lacking, (of) => of.tree))
        for (let i = 0; i < group.length; i += BATCH) {
          if (this.finishing || !(await this.goes())) return 0;
          if ((await store.disk(false))?.low)
            throw new GroveIndexError("disk_full", "The disk is almost full.", {
              hint: "Give the index a larger disk. The job then goes on.",
            });
          const compared = group.slice(i, i + BATCH);
          let batch = compared;
          // What was changed since the comparison is taken as it is now, before it is paid for.
          if ((await store.written()) !== seen) {
            const now = new Map([[tree, compared.map(({ path }) => path)]]);
            batch = (await store.differences(layout.rowsName, now)).lacking;
          }
          if (!batch.length) {
            looked.lacking -= compared.length;
            continue;
          }
          const paths = batch.map(({ path }) => path);
          const remake = await Remake.of(
            store,
            tree,
            paths,
            next,
            this.blobs,
            this.sourceFor(tree),
            { deferMedia: this.folderBuild(tree) },
          );
          const records = await remake.records(tree, spare);
          const rows = Map.groupBy(records, ({ path }) => path as string);
          const documents = batch.map((of) => ({ of, records: rows.get(of.path) ?? [] }));
          const wrote = await locked(
            store,
            async () => {
              // A cancelled job has dropped the table, which nothing may bring back.
              if (!(await this.goes())) return undefined;
              const written = await store.putBeside(layout, documents);
              // After the rows: a removal finds a cached vector by the rows that have it.
              for (const [key, vectors] of remake.paid(tree, written))
                await store.cacheVectors(key, vectors);
              return new Set(written);
            },
            signal,
          );
          if (!wrote) return 0;
          const changed = batch.filter((of) => !wrote.has(of));
          for (const [key, vectors] of remake.paid(tree, changed)) {
            const kept = this.spare.get(key) ?? new Map<string, CachedVector>();
            for (const vector of vectors) kept.set(vecKey(vector.sha256, vector.view), vector);
            this.spare.set(key, kept);
          }
          looked.lacking -= compared.length;
          this.o.folder?.progress(documentsInIndex - looked.lacking, documentsInIndex);
          store.copy?.soon();
        }
      // From here on only what is written after the mark can differ.
      this.mark = mark;
      if (!written) this.unchecked = undefined;
      else if (this.unchecked)
        for (const [tree, paths] of written)
          this.unchecked.set(tree, [...new Set([...(this.unchecked.get(tree) ?? []), ...paths])]);
      this.unindexed += lacking.length;
      // Until what is written in the meantime is little, no save is held back for it.
      const much = whole || performance.now() - began > CATCH_UP_MS;
      if (!this.held && much && (lacking.length || over.length)) return 0;
      // The last saves are few: a search compares them one by one until the next upkeep.
      if (!this.held && this.unindexed > (this.indexed ? UNINDEXED : -1)) {
        if (!(await store.indexBeside(layout))) return LOOK_MS;
        this.indexed = true;
        this.unindexed = 0;
        store.copy?.soon();
      }
      this.known = looked.missing = await this.missing(true, this.unchecked);
      this.unchecked = new Map();
      this.looked = looked;
      if (!lacking.length && !over.length) this.filled = seen;
      else if (this.held) return 0;
    }
    if (this.o.folder && !this.synced && !this.finishing && this.filled === seen) {
      await this.o.folder.sync(false);
      this.synced = true;
      this.omitDeferred(this.known);
      return 0;
    }
    if (this.o.folder && !this.synced) return 0;
    if (this.known.size && !(await this.job())?.anyway) {
      this.calmed();
      // To compare again reads the tables, which must not become all that the disk does.
      return Math.max(LOOK_MS, 10 * (this.looked?.tookMs ?? 0));
    }
    if (!this.held) {
      const release = await this.o.calm(CALM_MS);
      if (!release) return CALM_MS;
      this.held = { release, until: Date.now() + CALM_MS };
      return 0;
    }
    const switched = await locked(store, async () => {
      if (this.finishing || !(await this.goes()) || (await store.written()) !== seen) return false;
      if (!this.back && this.o.folder?.deferred.size)
        this.note(await store.ledger(true), { syncPending: true });
      await store.switchTo(layout, next.map(embedderRecord));
      // In the same hold, so that no step that waits for the lock writes to this table any more.
      store.retired = true;
      return true;
    });
    if (switched) return this.turn();
    if (Date.now() < this.held.until) return 0;
    // Writes go on that were there before: they are let through, and it is tried again.
    this.calmed();
    return CALM_MS;
  }

  /** Has the program serve the table that counts now. The saves wait until it does. */
  private async turn(): Promise<undefined> {
    this.store.retired = true;
    this.note(await this.store.ledger(true), { open: false });
    this.building = false;
    try {
      await this.o.switched();
    } finally {
      this.calmed();
    }
  }

  /** The ids of the spaces that take each kind of media. */
  private takes(spaces: Embedder[]): Record<string, string[]> {
    return Object.fromEntries(
      (["image", "audio", "video"] as const).map((kind) => [
        kind,
        spaces.filter((s) => indexedInputs(s, spaces).includes(kind)).map(({ id }) => id),
      ]),
    );
  }

  private omitDeferred(found: Look["missing"]) {
    const paths = found.get(this.o.collection);
    if (!paths || !this.o.folder) return;
    for (const path of this.o.folder.deferred) paths.delete(path);
    if (!paths.size) found.delete(this.o.collection);
  }

  /** The documents whose media lacks a vector in the later table, and had one in the earlier. */
  private async missing(building: boolean, only?: Map<string, string[]>): Promise<Look["missing"]> {
    const { current, next } = this.o;
    const found: Look["missing"] = new Map();
    if (!next) return found;
    // What is not looked at stands as it was found.
    if (only)
      for (const [tree, paths] of this.known) {
        const again = new Set(only.get(tree));
        const others = new Set([...paths].filter((path) => !again.has(path)));
        if (others.size) found.set(tree, others);
      }
    const own = [this.store.layout.rowsName, this.takes(current)] as const;
    const other = [this.layout!.rowsName, this.takes(next)] as const;
    const [later, earlier] = building ? [other, own] : [own, other];
    for (const of of only ? pagesOf(only) : [undefined]) {
      const before = await this.store.withoutVector(...earlier, of);
      for (const [key, { tree, path }] of await this.store.withoutVector(...later, of)) {
        if (before.has(key)) continue;
        const paths = found.get(tree) ?? new Set();
        found.set(tree, paths.add(path));
      }
    }
    if (building) this.omitDeferred(found);
    return found;
  }

  /** Looks for the status. What a round finds meanwhile is newer, and stands. */
  private async look(building: boolean): Promise<Look> {
    const began = performance.now();
    const before = this.looked;
    const { lacking } = building
      ? await this.store.differences(this.layout!.rowsName)
      : { lacking: [] };
    // Documents that the new table lacks are not looked at: what was missing before still is.
    const missing = lacking.length ? this.known : await this.missing(building);
    const tookMs = performance.now() - began;
    if (this.looked && this.looked !== before) return this.looked;
    this.looked = { lacking: lacking.length, missing, at: Date.now(), tookMs };
    return this.looked;
  }

  /** How it stands. Without a build the counts are read, and else are the job's last. */
  async status(): Promise<ReindexStatus> {
    return this.statusFor(await this.job());
  }

  async statusForPlan() {
    const job = await this.job();
    const status = await this.statusFor(job);
    return { status, back: job?.open ? !!job.back : status.state === "switched" };
  }

  private async statusFor(job: Job | undefined): Promise<ReindexStatus> {
    const { current, next } = this.o;
    const named = { from: current.map(shown), ...(next && { to: next.map(shown) }) };
    const documents = await this.store.documents();
    if (!job?.open && !(await this.store.aside()).length)
      return { state: "none", ...named, documents, done: 0 };
    const building = job?.open === true && job.table === this.layout?.rowsName;
    let look = this.looked;
    // A comparison reads the whole table: it is made again only after ten times as long.
    if (!look || (!this.running && Date.now() - look.at > 10 * look.tookMs))
      look = await this.look(building);
    // Keep the full set for wanted(). A fresh process has no deferred listing yet.
    const ids: string[] = [];
    for (const [tree, paths] of look.missing) {
      if (building && !job.back && this.folderBuild(tree)) {
        for await (const { batch, held } of sourceBatches(this.store, tree, [...paths], (id) => id))
          for (const id of batch) if (held.get(id)?.origin !== "folder") ids.push(id);
      } else for (const id of paths) ids.push(id);
    }
    const blocked = job?.open ? this.blocked : undefined;
    return {
      state: !job?.open
        ? "switched"
        : job.control || blocked
          ? "paused"
          : this.filled !== undefined && ids.length
            ? "missing"
            : "building",
      ...named,
      ...(job?.open && { job: job.job }),
      documents,
      done: Math.max(0, documents - look.lacking),
      ...(ids.length && { missing: { documents: ids.length, ids: ids.slice(0, 100) } }),
      ...(blocked && { blocked }),
    };
  }
}
