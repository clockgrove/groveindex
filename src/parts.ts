/**
 * Parts: the media of documents on their way into an index kept in a folder, as files of raw bytes
 * named by their sha256. A part is the bytes of one or more views, one after the other; a view says
 * which part holds it, where, and how long it is.
 *
 * A part arrives in its collection's folder under `parts/`, where nothing names it: it goes when
 * it has rested a day, or sooner when its room is needed. Once a job's document names it, it is a
 * hard link beside the job's queue file as well, and the ledger keeps it as it keeps that file.
 * There its name ends in the folder's own mark, so that no two folders give a file of a copy in a
 * bucket the same name.
 */
import { createHash, randomUUID } from "node:crypto";
import { link, mkdir, open, readdir, rename, rm, stat, utimes } from "node:fs/promises";
import { join } from "node:path";
import type { SyncDocument, SyncView } from "./contract/sync.ts";
import { syncFolders } from "./durable.ts";
import { GroveIndexError } from "./errors.ts";
import { imagePixels, mediaSeconds } from "./hosted/media.ts";
import { QUEUE_FOLDER } from "./lance-store.ts";
import { modalityOf } from "./portable.ts";
import {
  changed,
  contentHash,
  keptVersion,
  problemOf,
  type ReadProblem,
  sha256Hex,
  unreadable,
} from "./source.ts";

/** Where parts that nothing names yet are kept, by collection. */
export const PARTS_FOLDER = "parts";
/** How long a part that nothing names is kept. */
export const PART_KEPT_MS = 24 * 60 * 60_000;
/** The bytes a part made here holds at most, unless one view has more. */
export const PART_BYTES = 8 * 1024 * 1024;
/** What is read of a view to measure it, before the whole of it is. */
const HEAD_BYTES = 64 * 1024;

const NAME = /^[0-9a-f]{64}$/;
/** A part as a job keeps it: its name and the mark of the folder that took it. */
const KEPT = /^[0-9a-f]{64}\.[0-9a-f-]{36}$/;

/** A part as the ledger and a copy name it: a file beside the queue files. */
export const partFile = (name: string): string => `${QUEUE_FOLDER}/${name}`;

const invalid = (message: string, details: Record<string, unknown> = {}) =>
  new GroveIndexError("invalid_input", message, { details });

export function checkPartName(name: string): void {
  if (!NAME.test(name))
    throw invalid("A part is named by the sha256 of its bytes, in lowercase hex.");
}

const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === "ENOENT";

/** A view whose media is in a part. */
export type PartView = SyncView & { part: string; at: number; bytes: number };

export const inPart = (v: SyncView): v is PartView => v.part !== undefined;

/** Refuses a view whose place in its part is not one. */
function checkRange(id: string, v: PartView, kept = false): void {
  if (kept ? !KEPT.test(v.part) : !NAME.test(v.part)) checkPartName("");
  const whole = (n: unknown) => typeof n === "number" && Number.isSafeInteger(n);
  if (!whole(v.at) || !whole(v.bytes) || v.at < 0 || v.bytes < 1)
    throw invalid(`View "${v.view}" of "${id}" names no bytes of its part.`, { id, view: v.view });
}

/** Reads `bytes` bytes at `at` of a file, or fewer where it ends. */
async function range(path: string, at: number, bytes: number): Promise<Uint8Array> {
  const file = await open(path, "r");
  try {
    const into = new Uint8Array(bytes);
    let got = 0;
    while (got < bytes) {
      const { bytesRead } = await file.read(into, got, bytes - got, at + got);
      if (bytesRead === 0) break;
      got += bytesRead;
    }
    return into.subarray(0, got);
  } finally {
    await file.close();
  }
}

/** A document as its job keeps it, and what that took. */
export interface Kept {
  doc: SyncDocument;
  /** The parts its views name, as the ledger names them. */
  files: string[];
  /** Set when a view could not be read: the document is indexed without it. */
  problem?: ReadProblem;
}

/** The parts of one collection of an index folder. */
export class Parts {
  private readonly folder: string;
  private readonly dir: string;
  /** Asks for room on the disk before bytes are written. */
  private readonly room: (bytes: number) => Promise<void>;

  /** The folder's own mark. */
  private readonly home: () => Promise<string>;

  constructor(
    dir: string,
    collection: string,
    room: (bytes: number) => Promise<void>,
    home: () => Promise<string>,
  ) {
    this.home = home;
    this.dir = dir;
    this.folder = join(dir, PARTS_FOLDER, sha256Hex(collection));
    this.room = room;
  }

  private path(name: string): string {
    checkPartName(name);
    return join(this.folder, name);
  }

  /** How long a part of this collection is, when it is here; asking keeps it a day longer. */
  async held(name: string): Promise<number | undefined> {
    const path = this.path(name);
    try {
      const { size } = await stat(path);
      const now = new Date();
      await utimes(path, now, now);
      return size;
    } catch (error) {
      if (missing(error)) return undefined;
      throw error;
    }
  }

  /** Room for `bytes`: parts that nothing names make way, the oldest first. */
  private async makeRoom(bytes: number): Promise<void> {
    try {
      return await this.room(bytes);
    } catch (error) {
      if (!(error instanceof GroveIndexError) || error.code !== "disk_full") throw error;
      for (const { path } of await unnamed(this.dir)) {
        await rm(path, { force: true });
        try {
          return await this.room(bytes);
        } catch (again) {
          if (!(again instanceof GroveIndexError) || again.code !== "disk_full") throw again;
        }
      }
      throw error;
    }
  }

  /**
   * Writes a part from its bytes as they come, at most `limit` of them, and answers its name and
   * length. With `name`, the bytes must have that hash. It is on the disk when this returns.
   */
  async take(
    chunks: AsyncIterable<Uint8Array>,
    limit: number,
    name?: string,
    expected?: number,
  ): Promise<{ part: string; bytes: number }> {
    if (name !== undefined) {
      const size = await this.held(name);
      if (size !== undefined) return { part: name, bytes: size };
    }
    await this.makeRoom(2 * (expected ?? limit));
    const made = await mkdir(this.folder, { recursive: true });
    const temporary = join(this.folder, `${randomUUID()}.part`);
    const hash = createHash("sha256");
    let bytes = 0;
    try {
      const file = await open(temporary, "wx");
      try {
        for await (const chunk of chunks) {
          bytes += chunk.length;
          if (bytes > limit)
            throw new GroveIndexError(
              "payload_too_large",
              `A part is over the limit of ${limit} bytes.`,
              { details: { limit } },
            );
          hash.update(chunk);
          await file.write(chunk);
        }
        await file.sync();
      } finally {
        await file.close();
      }
      const actual = hash.digest("hex");
      if (name !== undefined && actual !== name)
        throw new GroveIndexError("hash_mismatch", "The part's bytes are not what its name says.", {
          details: { sha256: name, actual },
        });
      if (bytes === 0) throw invalid("A part has at least one byte.");
      await rename(temporary, join(this.folder, actual));
      await syncFolders(this.folder, made ? this.dir : this.folder);
      return { part: actual, bytes };
    } finally {
      await rm(temporary, { force: true });
    }
  }

  /**
   * The parts a request's documents name that are not here, or not as long as a view says. Each
   * view's place is checked first.
   */
  async lacking(documents: SyncDocument[]): Promise<Map<string, string[]>> {
    const sizes = new Map<string, number | undefined>();
    const lacking = new Map<string, string[]>();
    for (const doc of documents) {
      const gone = new Set<string>();
      for (const v of doc.content?.views ?? []) {
        if (!inPart(v)) continue;
        checkRange(doc.id, v);
        if (!sizes.has(v.part)) sizes.set(v.part, await this.held(v.part));
        const size = sizes.get(v.part);
        if (size === undefined) gone.add(v.part);
        else if (v.at + v.bytes > size)
          throw invalid(`View "${v.view}" of "${doc.id}" ends past its part.`, {
            id: doc.id,
            view: v.view,
            part: v.part,
          });
      }
      if (gone.size) lacking.set(doc.id, [...gone]);
    }
    return lacking;
  }

  /** The request with a way to read each view that is in a part of this collection. */
  reading(documents: SyncDocument[]): SyncDocument[] {
    return documents.map((doc) =>
      doc.content?.views.some(inPart)
        ? {
            ...doc,
            content: {
              ...doc.content,
              views: doc.content.views.map((v) =>
                inPart(v) ? { ...v, read: reader(this.path(v.part), v), size: v.bytes } : v,
              ),
            },
          }
        : doc,
    );
  }

  /**
   * Puts parts of this collection beside the queue files, for the ledger to name at once. A part
   * that has gone meanwhile is refused: the request is sent again.
   */
  async name(files: string[]): Promise<void> {
    if (!files.length) return;
    const queue = join(this.dir, QUEUE_FOLDER);
    const made = await mkdir(queue, { recursive: true });
    const now = new Date();
    for (const name of partNames(files)) {
      const to = join(queue, name);
      try {
        await link(this.path(name.slice(0, 64)), to);
      } catch (error) {
        if (missing(error))
          throw new GroveIndexError("unavailable", "A part went while its document was taken.", {
            details: { part: name, retryAfterMs: 0 },
          });
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
      // A new name beside the queue files is not a stray, however old its bytes are.
      await utimes(to, now, now);
    }
    await syncFolders(queue, made ? this.dir : queue);
  }

  /** Where the bytes of parts are before a job names them, by the name the job gives each. */
  sources(files: string[]): { key: string; from: string }[] {
    return files.map((key) => ({ key, from: this.path(partNames([key])[0]!.slice(0, 64)) }));
  }

  /**
   * A document as its job keeps it: every media view in a part. A view that only has a way to be
   * read is read here, a part at a time, into parts of this collection.
   */
  async keep(doc: SyncDocument): Promise<Kept> {
    const content = doc.content;
    if (!content) return { doc, files: [] };
    const views: SyncView[] = [];
    const names = new Set<string>();
    let failed: GroveIndexError | undefined;
    // Views read here wait in `filling` until the part they go to is written.
    let filling: { view: SyncView; bytes: Uint8Array }[] = [];
    let filled = 0;
    const flush = async () => {
      if (!filling.length) return;
      const group = filling;
      filling = [];
      filled = 0;
      const total = group.reduce((sum, { bytes }) => sum + bytes.length, 0);
      const { part } = await this.take(
        (async function* () {
          for (const { bytes } of group) yield bytes;
        })(),
        total,
        undefined,
        total,
      );
      names.add(part);
      let at = 0;
      for (const { view, bytes } of group) {
        views.push({ ...view, part, at, bytes: bytes.length });
        at += bytes.length;
      }
    };
    for (const sent of content.views) {
      const { read, size: _size, ...view } = sent;
      const kind = modalityOf(view.kind);
      if (kind === "text") {
        // Every view keeps its place among the others.
        await flush();
        views.push(view);
        continue;
      }
      if (inPart(view)) {
        await flush();
        names.add(view.part);
        views.push(view);
        continue;
      }
      let bytes: Uint8Array | undefined;
      const inline = view[kind];
      if (inline !== undefined) bytes = Buffer.from(inline, "base64");
      else if (read) {
        try {
          bytes = await read();
        } catch (error) {
          if (!unreadable(error)) throw error;
          failed = error;
          continue;
        }
      }
      if (bytes === undefined || bytes.length === 0) {
        // A view the index holds the vector of already.
        await flush();
        views.push(view);
        continue;
      }
      const { image: _image, audio: _audio, video: _video, ...bare } = view;
      if (filled > 0 && filled + bytes.length > PART_BYTES) await flush();
      filling.push({ view: bare, bytes });
      filled += bytes.length;
    }
    await flush();
    const problem = failed && problemOf(failed);
    const home = await this.home();
    const kept = (name: string) => `${name}.${home}`;
    return {
      doc: {
        ...doc,
        version: keptVersion(doc.version, problem),
        content: {
          ...content,
          sha256: contentHash(content.sha256, failed),
          views: views.map((v) => (inPart(v) ? { ...v, part: kept(v.part) } : v)),
        },
      },
      files: [...names].map((name) => partFile(kept(name))),
      ...(problem && { problem }),
    };
  }
}

/** The names of parts as the ledger names them. */
export const partNames = (files: string[]): string[] =>
  files.map((file) => file.slice(QUEUE_FOLDER.length + 1));

/** Reads a view from its place in a file. Fewer bytes than it names means the file is not the part. */
const reader = (path: string, v: PartView) => async (): Promise<Uint8Array> => {
  let bytes: Uint8Array;
  try {
    bytes = await range(path, v.at, v.bytes);
  } catch (error) {
    if (!missing(error)) throw error;
    throw changed(v.view);
  }
  if (bytes.length !== v.bytes) throw changed(v.view);
  return bytes;
};

/**
 * A queued document with a way to read each view that is in a part, and with each such view's
 * pixels or seconds as its own bytes say them: what a sender said of them is not kept.
 */
export async function queuedDocument(dir: string, doc: SyncDocument): Promise<SyncDocument> {
  if (!doc.content?.views.some(inPart)) return doc;
  const views: SyncView[] = [];
  for (const v of doc.content.views) {
    if (!inPart(v)) {
      views.push(v);
      continue;
    }
    checkRange(doc.id, v, true);
    const path = join(dir, partFile(v.part));
    const read = reader(path, v);
    const measure = modalityOf(v.kind) === "image" ? imagePixels : mediaSeconds;
    let measured: number | undefined;
    try {
      const head = await range(path, v.at, Math.min(v.bytes, HEAD_BYTES));
      measured = measure(head) ?? (v.bytes > HEAD_BYTES ? measure(await read()) : undefined);
    } catch (error) {
      // The view fails when it is read, and its document with it or without it, as the reader decides.
      if (!missing(error) && !unreadable(error)) throw error;
    }
    const { pixels: _pixels, seconds: _seconds, ...rest } = v;
    views.push({
      ...rest,
      read,
      size: v.bytes,
      ...(measured !== undefined &&
        (modalityOf(v.kind) === "image" ? { pixels: measured } : { seconds: measured })),
    });
  }
  return { ...doc, content: { ...doc.content, views } };
}

/** The parts of a folder that nothing names, the oldest first. */
async function unnamed(dir: string): Promise<{ path: string; at: number }[]> {
  const root = join(dir, PARTS_FOLDER);
  const found: { path: string; at: number }[] = [];
  for (const collection of await readdir(root).catch(() => [])) {
    for (const name of await readdir(join(root, collection)).catch(() => [])) {
      const path = join(root, collection, name);
      const file = await stat(path).catch(() => undefined);
      if (file?.isFile()) found.push({ path, at: file.mtimeMs });
    }
  }
  return found.sort((a, b) => a.at - b.at);
}

/** Deletes the parts that nothing names and that have rested a day, half-written ones too. */
export async function sweepParts(dir: string, now = Date.now()): Promise<void> {
  for (const { path, at } of await unnamed(dir))
    if (at < now - PART_KEPT_MS) await rm(path, { force: true });
}
