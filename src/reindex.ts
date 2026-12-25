/**
 * A change of embedders without a stop. A job fills a second documents table beside the one that
 * searches read: it embeds what the index holds with the next set of embedders, without the step
 * lock, and writes it under it, and compares again until nothing differs. Then one commit makes
 * the new table the one that counts. The table before is kept as it is for the way back.
 *
 * What was embedded from text is made again from the text the index holds. A picture, a sound or a
 * video is not in the index: its vector comes from the save that brought it, when that was made
 * during the build, or from the blob source. A document without one is `missing`.
 */
import { setImmediate } from "node:timers/promises";
import type { BlobSource } from "./blob-source.ts";
import { wrapMarkdown } from "./canonical.ts";
import type { ReindexStatus } from "./contract/reindex.ts";
import { checkDeadline } from "./deadline.ts";
import {
  type Embedder,
  type EmbedderInput,
  embedderKey,
  indexedInputs,
  passageModelOf,
} from "./embedder.ts";
import { GroveIndexError } from "./errors.ts";
import {
  embedPieces,
  fitted,
  isDocumentTextRow,
  missingBy,
  modalityOf,
  type Piece,
  VECTOR_TAG,
  vecKey,
} from "./indexer.ts";
import { type LanceStore, SEGMENT, type Stamped, type TableLayout } from "./lance-store.ts";
import { passages } from "./passages.ts";
import { plainWords } from "./portable.ts";
import { type Anchor, sha256Hex, type ViewKind } from "./source.ts";
import { stagedStore } from "./staged-store.ts";

type Held = Record<string, unknown>;

/** The documents read, embedded and written at once. */
const BATCH = 32;

const present = (v: unknown) => v !== null && v !== undefined;
const shown = ({ id, revision }: { id: string; revision: string }) => ({ id, revision });
const anchorOf = (record: Held) =>
  record.viewAnchor ? (JSON.parse(record.viewAnchor as string) as Anchor) : undefined;

const textOf = (record: Held) => (record.text as string | null) ?? "";

/** Whether a record is a document's own text, not a view of it. */
const isOwn = (record: Held) =>
  !record.view || isDocumentTextRow(record as { key: string; tree: string; path: string });

/** What a record's text is embedded as: the plain text of a passage's Markdown. */
function plainOf(record: Held): string {
  if (isOwn(record) || record.viewKind !== "text") return textOf(record);
  return passages(wrapMarkdown(textOf(record)), [])
    .map(({ plain }) => plain)
    .join("\n\n");
}

/** The passages of a document whose own text is `own`, when they hold all of that. */
function holdingAll(own: Held, rows: Held[]): Held[] | undefined {
  const parts = rows
    .filter(
      (row) =>
        row._row === "part" && row !== own && modalityOf(row.viewKind as ViewKind) === "text",
    )
    .sort((a, b) => String(a.key).localeCompare(String(b.key), "en", { numeric: true }));
  const joined = plainWords(parts.map(textOf).join("\n"));
  return parts.length > 0 && joined === plainWords(textOf(own)) ? parts : undefined;
}

/** The title and headings a held passage was embedded with. The index keeps them as plain words. */
function labelOf(record: Held): string {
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

function pieceOf(record: Held, blobs?: BlobSource): Piece {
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
  const sha256 = record.sha256 as string;
  return { ...piece, sha256, ...(blobs && { read: () => mediaOf(blobs, sha256) }) };
}

async function mediaOf(blobs: BlobSource, sha256: string): Promise<Uint8Array> {
  const read = await blobs.read(sha256);
  if (read.found) return read.bytes;
  throw new GroveIndexError("decode_failed", "The blob source does not have this media.", {
    details: { sha256, reason: read.reason },
  });
}

/** Documents of the index as the next embedders take them: text is cut again only where it is too long for them. */
export class Remake {
  private readonly parts: { record: Held; pieces: Piece[] }[] = [];
  /** The rows that go over as they are. */
  private readonly plain: Held[] = [];
  private readonly store: LanceStore;
  private readonly next: Embedder[];
  /** The spaces that the index has now too: their vectors go over. */
  private readonly same: Embedder[];
  private readonly recordOf = new Map<Piece, Held>();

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
  ): Promise<Remake> {
    const recorded = new Set((await store.embedders()).map((r) => `${r.id}@${r.revision}`));
    const same = next.filter((space) => recorded.has(embedderKey(space)));
    const made = new Remake(store, next, same);
    const model = passageModelOf(next);
    const ids = same.map(({ id }) => id);
    const rows = await store.rowsOf(tree, paths, ids);
    const byPath = Map.groupBy(rows, (row) => row.path);
    for (const record of rows) {
      checkDeadline();
      const own = record._row === "part" && record.viewKind === "text" && isOwn(record);
      const whole = own ? holdingAll(record, byPath.get(record.path)!) : undefined;
      // A passage model takes the passages alone, and any other the text they hold as well.
      if (whole && model) continue;
      if (record._row !== "part") made.plain.push(record);
      else if (SEGMENT.test(record.key as string)) {
        // A part that a space's job cut of a clip is that space's alone.
        if (ids.some((id) => present(record[store.columnOf(id)]))) made.plain.push(record);
      } else {
        const piece = pieceOf(record, blobs);
        if (whole) {
          piece.content = whole.map(plainOf).join("\n\n");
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

  /** The rows for the next table, with every vector that can be made. */
  async records(tree: string): Promise<Held[]> {
    const { store, next } = this;
    // Only a vendor job's record is written before the rows.
    const { store: staged } = stagedStore(store, async (write) => {
      const held = await store.hold();
      try {
        await write();
      } finally {
        await held.release();
      }
    });
    const { asked, bySpace } = await embedPieces(
      { store: staged, tree, embedders: next },
      this.pieces,
      { embeddedImages: 0, embeddedTexts: 0, embeddedAudio: 0, embeddedVideo: 0 },
      new Map(),
      this.skip,
    );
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
    space: string;
    modality: EmbedderInput;
    content?: Uint8Array | string;
    seconds?: number;
    pixels?: number;
  }[];
  /** Some of its media is not in the vector cache, and there is no blob source to read it from. */
  missing?: "media";
}

/** The documents that a table for `next` lacks, a page at a time, with what each would embed. Embeds nothing. */
export async function* unfilled(store: LanceStore, next: Embedder[]): AsyncIterable<Unfilled[]> {
  const blobs = store.reindex?.blobs;
  const { lacking } = await store.differences(store.layoutOf(next).rowsName);
  for (const [tree, group] of Map.groupBy(lacking, (of) => of.tree))
    for (let i = 0; i < group.length; i += BATCH) {
      const page: Unfilled[] = [];
      for (const of of group.slice(i, i + BATCH)) {
        const made = await Remake.of(store, tree, [of.path], next, blobs);
        const document: Unfilled = { of, wanted: [] };
        const asked = await missingBy(store, tree, next, made.pieces, made.skip);
        for (const { space, wanted, cached, segmented, submitted } of asked)
          for (const [key, { modality, content, reads, seconds, pixels }] of wanted) {
            if (cached.has(key) || segmented.has(key) || submitted.has(key)) continue;
            if (content === undefined && !reads) document.missing = "media";
            else
              document.wanted.push({
                space: space.id,
                modality,
                ...(content !== undefined && { content }),
                ...(seconds !== undefined && { seconds }),
                ...(pixels !== undefined && { pixels }),
              });
          }
        page.push(document);
      }
      yield page;
    }
}

/** The bytes of disk that a second table for `next` can take. */
export const neededBytes = (store: LanceStore, next: Embedder[]): Promise<number> =>
  store.besideBytes(store.layoutOf(next));

/** What the ledger keeps of the job. */
export interface ReindexDetails {
  reindex: {
    to: { id: string; revision: string }[];
    table: string;
    /** Until it has switched, or was cancelled. */
    open: boolean;
    /** It goes back to the table that was kept. */
    back?: true;
    /** It switches with documents missing. */
    anyway?: true;
  };
}

/** How the two tables compare. */
interface Look {
  documents: number;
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
}

/** The change of embedders of one folder, in the program that serves it. */
export class Reindex {
  readonly blobs?: BlobSource;
  private readonly o: ReindexOptions;
  private readonly store: LanceStore;
  private readonly layout?: TableLayout;
  private running?: Promise<void>;
  private blocked?: { code: string; message: string; hint?: string };
  private looked?: Look;
  /** Everything that can be made is there. */
  private filled = false;

  constructor(o: ReindexOptions) {
    this.o = o;
    this.store = o.store;
    this.blobs = o.blobs;
    this.layout = o.next && o.store.layoutOf(o.next);
  }

  private async job() {
    const found = (await this.store.ledger())?.reindexing<ReindexDetails>();
    return found && { ...found, ...found.details.reindex };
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

  /** The documents whose media lacks a vector in the later table, and had one in the earlier. */
  private async missing(building: boolean): Promise<Look["missing"]> {
    const { current, next } = this.o;
    const found: Look["missing"] = new Map();
    if (!next) return found;
    const own = [this.store.layout.rowsName, this.takes(current)] as const;
    const other = [this.layout!.rowsName, this.takes(next)] as const;
    const [later, earlier] = building ? [other, own] : [own, other];
    const before = await this.store.withoutVector(...earlier);
    for (const [key, { tree, path }] of await this.store.withoutVector(...later)) {
      if (before.has(key)) continue;
      const paths = found.get(tree) ?? new Set();
      found.set(tree, paths.add(path));
    }
    return found;
  }

  private async look(building: boolean): Promise<Look> {
    const began = performance.now();
    const { total, lacking } = building
      ? await this.store.differences(this.layout!.rowsName)
      : { total: await this.store.documents(), lacking: [] };
    const missing = lacking.length ? new Map() : await this.missing(building);
    const tookMs = performance.now() - began;
    this.looked = { documents: total, lacking: lacking.length, missing, at: Date.now(), tookMs };
    return this.looked;
  }

  /** How it stands. Without a build the counts are read, and else are the job's last. */
  async status(): Promise<ReindexStatus> {
    const { current, next } = this.o;
    const job = await this.job();
    const named = { from: current.map(shown), ...(next && { to: next.map(shown) }) };
    if (!job?.open && !(await this.store.aside()).length)
      return { state: "none", ...named, documents: await this.store.documents(), done: 0 };
    const building = job?.open === true && job.table === this.layout?.rowsName;
    let look = this.looked;
    // A comparison reads the whole table: it is made again only after ten times as long.
    if (!look || (!this.running && Date.now() - look.at > 10 * look.tookMs))
      look = await this.look(building);
    const ids = [...look.missing.values()].flatMap((paths) => [...paths]);
    const blocked = job?.open ? this.blocked : undefined;
    return {
      state: !job?.open
        ? "switched"
        : job.control || blocked
          ? "paused"
          : this.filled && ids.length
            ? "missing"
            : "building",
      ...named,
      ...(job?.open && { job: job.job }),
      documents: look.documents,
      done: look.documents - look.lacking,
      ...(ids.length && { missing: { documents: ids.length, ids: ids.slice(0, 100) } }),
      ...(blocked && { blocked: { code: blocked.code, message: blocked.message } }),
    };
  }
}
