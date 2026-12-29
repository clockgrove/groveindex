/**
 * Parts: the media of documents on their way into an index kept in a folder, as files of raw bytes
 * named by their sha256. A part is the bytes of one or more views, one after the other; a view says
 * which part holds it, where, and how long it is.
 *
 * A part arrives in its collection's folder under `parts/`, where nothing names it: it goes when
 * it has rested a day, or sooner when its room is needed. Once a job's document names it, it is a
 * hard link beside the job's queue file as well, and the ledger keeps it as it keeps that file.
 * There its name ends in its collection and the folder's own mark: no collection reads another's
 * part, and no two folders give a file of a copy in a bucket the same name. Once the job is
 * recorded the part is only there, and it goes with the job.
 */
import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { link, mkdir, open, readdir, rename, rm, stat, utimes } from "node:fs/promises";
import { join } from "node:path";
import type { SyncDocument, SyncView } from "./contract/sync.ts";
import { privateFolder, syncFolders } from "./durable.ts";
import { GroveIndexError } from "./errors.ts";
import { imagePixels, mediaSeconds } from "./hosted/media.ts";
import { QUEUE_FOLDER } from "./lance-store.ts";
import { afterRead, modalityOf } from "./portable.ts";
import {
  changed,
  contentHash,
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
/** A part as a job keeps it: its name, its collection and the mark of the folder that took it. */
const KEPT = /^[0-9a-f]{64}\.[0-9a-f]{16}\.[0-9a-f-]{36}$/;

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

/** Refuses a view whose place in its part is not one, or that has bytes of its own as well. */
function checkRange(id: string, v: PartView, kept = false): void {
  if (kept ? !KEPT.test(v.part) : !NAME.test(v.part)) checkPartName("");
  if (
    modalityOf(v.kind) === "text" ||
    v.image !== undefined ||
    v.audio !== undefined ||
    v.video !== undefined
  )
    throw invalid(
      `View "${v.view}" of "${id}" is in a part, so it gives no bytes or text itself.`,
      {
        id,
        view: v.view,
      },
    );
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
  /** What a kept part's name says of its collection. */
  private readonly mark: string;

  constructor(
    dir: string,
    collection: string,
    room: (bytes: number) => Promise<void>,
    home: () => Promise<string>,
  ) {
    this.home = home;
    this.mark = sha256Hex(collection).slice(0, 16);
    this.dir = dir;
    this.folder = join(dir, PARTS_FOLDER, sha256Hex(collection));
    this.room = room;
  }

  private path(name: string): string {
    checkPartName(name);
    return join(this.folder, name);
  }

  /** The name a job of this collection keeps a part under. */
  private async kept(name: string): Promise<string> {
    return `${name}.${this.mark}.${await this.home()}`;
  }

  /** Where a part's bytes may be: as they arrived, and beside the queue files once a job has them. */
  private async places(name: string): Promise<string[]> {
    return [this.path(name), join(this.dir, partFile(await this.kept(name)))];
  }

  /**
   * How long a part of this collection is, when it is here: as it arrived, or kept by a job of
   * this collection. Asking keeps it a day longer.
   */
  async held(name: string): Promise<number | undefined> {
    for (const path of await this.places(name)) {
      try {
        const { size } = await stat(path);
        const now = new Date();
        await utimes(path, now, now);
        return size;
      } catch (error) {
        if (!missing(error)) throw error;
      }
    }
    return undefined;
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
    await this.room(2 * (expected ?? limit));
    await privateFolder(this.dir);
    const made = await mkdir(this.folder, { recursive: true });
    const temporary = join(this.folder, `${randomUUID()}.part`);
    const hash = createHash("sha256");
    let bytes = 0;
    try {
      const file = await open(temporary, "wx");
      let written: number;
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
          // Every byte of it: one write may take fewer.
          await file.appendFile(chunk);
        }
        await file.sync();
        written = (await file.stat()).size;
      } finally {
        await file.close();
      }
      const actual = hash.digest("hex");
      if (name !== undefined && actual !== name)
        throw new GroveIndexError("hash_mismatch", "The part's bytes are not what its name says.", {
          details: { sha256: name, actual },
        });
      if (bytes === 0) throw invalid("A part has at least one byte.");
      if (written !== bytes)
        throw new GroveIndexError("unavailable", "The part was not written whole.", {
          details: { bytes, written },
        });
      try {
        await rename(temporary, join(this.folder, actual));
      } catch (error) {
        // Windows does not replace a file that another call has open. The same name is the same bytes.
        if ((await this.held(actual).catch(() => undefined)) !== bytes) throw error;
      }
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
        if (!inPart(v)) {
          if (v.at !== undefined || v.bytes !== undefined)
            throw invalid(`View "${v.view}" of "${doc.id}" names a place and no part.`, {
              id: doc.id,
              view: v.view,
            });
          continue;
        }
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
  async reading(documents: SyncDocument[]): Promise<SyncDocument[]> {
    const out: SyncDocument[] = [];
    for (const doc of documents) {
      if (!doc.content?.views.some(inPart)) {
        out.push(doc);
        continue;
      }
      const views: SyncView[] = [];
      for (const v of doc.content.views)
        views.push(
          inPart(v) ? { ...v, read: reader(await this.places(v.part), v), size: v.bytes } : v,
        );
      out.push({ ...doc, content: { ...doc.content, views } });
    }
    return out;
  }

  /**
   * Puts parts of this collection beside the queue files, for the ledger to name at once. A part
   * that has gone meanwhile is refused: the request is sent again.
   */
  async name(files: string[]): Promise<void> {
    if (!files.length) return;
    const queue = join(this.dir, QUEUE_FOLDER);
    await privateFolder(this.dir);
    const made = await mkdir(queue, { recursive: true });
    const now = new Date();
    for (const name of partNames(files)) {
      const to = join(queue, name);
      try {
        await link(this.path(name.slice(0, 64)), to);
      } catch (error) {
        // A job of this collection keeps it already, or it has gone.
        if ((error as NodeJS.ErrnoException).code !== "EEXIST" && !missing(error)) throw error;
      }
      // A new name beside the queue files is not a stray, however old its bytes are.
      await utimes(to, now, now).catch((error) => {
        throw missing(error) ? went(name) : error;
      });
    }
    await syncFolders(queue, made ? this.dir : queue);
  }

  /**
   * Fails when one of these parts is not beside the queue files. Run where the ledger names them,
   * inside its transaction: a job that ends deletes its parts inside one as well, so a part that
   * is here then stays.
   */
  present(files: string[]): void {
    for (const file of files) if (!existsSync(join(this.dir, file))) throw went(file);
  }

  /** Deletes parts as they arrived, once a job keeps them. */
  async recorded(files: string[]): Promise<void> {
    for (const name of partNames(files)) await rm(this.path(name.slice(0, 64)), { force: true });
  }

  /** Where the bytes of parts are, by the name a job gives each. */
  sources(files: string[]): { key: string; from: string }[] {
    return files.map((key) => {
      const arrived = this.path(partNames([key])[0]!.slice(0, 64));
      return { key, from: existsSync(arrived) ? arrived : join(this.dir, key) };
    });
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
    const kept = new Map<string, string>();
    for (const name of names) kept.set(name, await this.kept(name));
    return {
      doc: {
        ...afterRead(doc, problem),
        content: {
          ...content,
          sha256: contentHash(content.sha256, failed),
          views: views.map((v) => (inPart(v) ? { ...v, part: kept.get(v.part)! } : v)),
        },
      },
      files: [...kept.values()].map(partFile),
      ...(problem && { problem }),
    };
  }
}

/** The names of parts as the ledger names them. */
export const partNames = (files: string[]): string[] =>
  files.map((file) => file.slice(QUEUE_FOLDER.length + 1));

/**
 * Reads a view from its place in the first of these files that is there. Fewer bytes than it names
 * means the file is not the part.
 */
const reader = (paths: string[], v: PartView) => async (): Promise<Uint8Array> => {
  for (const path of paths) {
    let bytes: Uint8Array;
    try {
      bytes = await range(path, v.at, v.bytes);
    } catch (error) {
      if (!missing(error)) throw error;
      continue;
    }
    if (bytes.length !== v.bytes) throw changed(v.view);
    return bytes;
  }
  throw changed(v.view);
};

class PartWent extends GroveIndexError {
  constructor(part: string) {
    super("unavailable", "A part went while its document was taken.", {
      details: { part, retryAfterMs: 0 },
    });
  }
}

const went = (part: string) => new PartWent(part);

/** Whether a request failed because a job that ended took a part with it. */
export const partWent = (error: unknown): boolean => error instanceof PartWent;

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
    const whole = reader([path], v);
    const pictured = modalityOf(v.kind) === "image";
    const measure = pictured ? imagePixels : mediaSeconds;
    let measured: number | undefined;
    let there = true;
    try {
      const head = await range(path, v.at, Math.min(v.bytes, HEAD_BYTES));
      measured = measure(head) ?? (v.bytes > HEAD_BYTES ? measure(await whole()) : undefined);
    } catch (error) {
      // The view fails when it is read, and its document with it or without it, as the reader decides.
      if (!missing(error) && !unreadable(error)) throw error;
      there = false;
    }
    // Sound and video whose length their bytes do not say are not taken on the sender's word.
    const read =
      there && !pictured && measured === undefined
        ? async (): Promise<Uint8Array> => {
            throw new GroveIndexError(
              "decode_failed",
              `The length of view "${v.view}" cannot be read from its bytes.`,
              { details: { view: v.view, reason: "unmeasured" } },
            );
          }
        : whole;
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

/** The parts of a folder that nothing names, the oldest first: `whole` unless still being written. */
async function unnamed(dir: string): Promise<{ path: string; at: number; whole: boolean }[]> {
  const root = join(dir, PARTS_FOLDER);
  const found: { path: string; at: number; whole: boolean }[] = [];
  for (const collection of await readdir(root).catch(() => [])) {
    for (const name of await readdir(join(root, collection)).catch(() => [])) {
      const path = join(root, collection, name);
      const file = await stat(path).catch(() => undefined);
      if (file?.isFile()) found.push({ path, at: file.mtimeMs, whole: NAME.test(name) });
    }
  }
  return found.sort((a, b) => a.at - b.at);
}

/** Deletes the parts that nothing names and that have rested a day, half-written ones too. */
export async function sweepParts(dir: string, now = Date.now()): Promise<void> {
  for (const { path, at } of await unnamed(dir))
    if (at < now - PART_KEPT_MS) await rm(path, { force: true });
}

/**
 * Does `check`, which fails with `disk_full` when a save has no room. Parts that nothing names
 * then make way, the oldest first, until it passes or none is left. One that is being written
 * stays: its sender is still here.
 */
export async function withRoom(dir: string, check: () => Promise<void>): Promise<void> {
  const full = (error: unknown) => error instanceof GroveIndexError && error.code === "disk_full";
  try {
    return await check();
  } catch (error) {
    if (!full(error)) throw error;
    for (const { path, whole } of await unnamed(dir)) {
      if (!whole) continue;
      await rm(path, { force: true });
      try {
        return await check();
      } catch (again) {
        if (!full(again)) throw again;
      }
    }
    throw error;
  }
}
