/**
 * Goes back to a snapshot. The server that writes the index builds the state to go back to in a
 * folder of its own inside the index folder, takes out what was removed since, and publishes it as
 * the index's copy: one change of `current`. Until that change nothing is different, so a restore
 * that ends early has done nothing. After it every server of the index finds the restored state in
 * the bucket: this one ends, and its next start makes its folder what the copy holds.
 */
import { randomUUID } from "node:crypto";
import { link, mkdir, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import { type Backups, type Manifest, type Place, readSnapshot, viewOf } from "./backup.ts";
import {
  type Bucket,
  BucketCopy,
  create,
  type Current,
  download,
  each,
  fill,
  FIRST,
  probe,
  readable,
  readCurrent,
  swapRecord,
  type Writing,
} from "./bucket-copy.ts";
import type { Restored } from "./contract/backup.ts";
import { GroveIndexError } from "./errors.ts";
import { FOLDER_FORMAT_VERSION, RESTORED, RESTORING } from "./index-format.ts";
import type { LanceStore } from "./lance-store.ts";
import { type Held, holderEnded, holderLock, lock } from "./ledger-lock.ts";
import { Ledger } from "./ledger.ts";
import type { ReindexDetails } from "./reindex.ts";
import type { Removal } from "./removal.ts";
import { dropS3Object, listS3Objects } from "./s3-request.ts";
import { slots } from "./several.ts";
import type { OnPublished } from "./telemetry.ts";

/** How many ids a restore names. */
const NAMED = 100;
const PARALLEL = 16;
/** How many documents one step takes out. */
const BATCH = 1_000;
/** How often the state before the restore is kept again, when something was committed meanwhile. */
const ROUNDS = 5;
/** BucketCopy retries on its own, but saves wait for this publish to finish. */
const PUBLISH_FAILURES = 3;

export interface RestoreOptions {
  /** The id of the restore, which is also the mark of `current` once it is made. */
  token: string;
  /** Whether documents that were removed since the snapshot come back. */
  bringBack: boolean;
  store: LanceStore;
  dir: string;
  ledger: Ledger;
  /** The index's copy. */
  bucket: Bucket;
  backups: Backups;
  /** Told the snapshot's id once nothing is known to stand against its restore. */
  begun: (snapshot: string) => void;
  /** Refuses saves from here on. */
  refuse: () => void;
  /** Publishes the folder as it is, and answers whether that landed. */
  publish: () => Promise<boolean>;
  /** Sends the folder's sign of life while its publish lock is held here. */
  signs: () => { lost: AbortSignal; stop(): Promise<void> };
  /** Told what the publish of the snapshot sent, once it is over. */
  onPublished?: OnPublished;
  /** Set where a second server takes over by itself. */
  takeOver?: Writing;
  signal: AbortSignal;
}

/** Whether the restore was made is not known here: the next start finds out. */
export class Uncertain extends GroveIndexError {
  constructor(cause: unknown) {
    super("unavailable", "The bucket did not say whether the index was restored.", { cause });
  }
}

const otherEmbedders = () =>
  new GroveIndexError("embedder_changed", "The snapshot is of other embedders or fields.", {
    hint: "Start the server with the embedders and fields the index had then, or go back to them with `gidx reindex --back` while their table is kept. Then restore it.",
  });

/**
 * Makes a snapshot the state of the index. A failure has changed nothing, but for `Uncertain`.
 * After an answer, or that error, the folder is no longer the index's.
 */
export async function restoreSnapshot(id: string, o: RestoreOptions): Promise<void> {
  const { token, store, dir, ledger, bucket, backups, signal } = o;
  const { kept, manifest } = await backups.pick(id, signal);
  // One that a later version took can be of a form that this one does not read.
  readable({ record: manifest.record, etag: "" }, FOLDER_FORMAT_VERSION);
  const documents = Object.keys(manifest.record.tables).filter((t) => t.startsWith("documents_"));
  if (documents.length && !documents.includes(store.documentsTable)) throw otherEmbedders();
  const beside = join(dir, RESTORING);
  const note = join(dir, RESTORED);
  if (!(await clearRestoring(dir)))
    throw new GroveIndexError("conflict", "Another program is restoring a snapshot here.", {
      hint: "Wait until that is done.",
    });
  const { here, bytes } = await shared(dir, manifest);
  // The ledger is built from its base, and cut into another one.
  await store.room(bytes + 2 * manifest.record.ledger.size, false);
  const alone = holderLock(dir, RESTORING);
  o.begun(kept.id);

  const held: { release(): unknown }[] = [];
  const letGo = async () => {
    for (const one of held.splice(0).reverse()) await one.release();
  };
  let target: LanceStore | undefined;
  let own: Ledger | undefined;
  let copy: BucketCopy | undefined;
  let signs: ReturnType<RestoreOptions["signs"]> | undefined;
  let sent = false;
  try {
    // Saves go on while the files come.
    await mkdir(beside, { recursive: true });
    await linked(dir, beside, here);
    await fill(backups.view(manifest), beside, manifest.record, { mark: token });
    signal.throwIfAborted();
    // It can hold the table of a change of embedders beside the one that counted then.
    target = store.like(beside);
    if (!(await target.counts())) throw otherEmbedders();

    // What is saved after the present state was kept would be in neither.
    o.refuse();
    held.push(await store.hold({ signal }));
    if (!(await store.counts()))
      throw new GroveIndexError("conflict", "The server changed its embedders meanwhile.");
    const now = await keptNow(o, note, held);
    // A second server must not take this one for lost, however long the next steps take.
    ledger.restoring = true;
    signs = o.signs();
    own = new Ledger(beside);
    const left = await settle(
      { store, ledger },
      { store: target, ledger: own },
      join(beside, "documents.db"),
      o.bringBack,
    );
    target.close();
    target = undefined;
    await signs.stop();
    signs.lost.throwIfAborted();
    const { landed, pulse, queue } = ledger.marks();
    own.write(() => {
      // Every snapshot that was taken so far can hold what the index holds no more.
      own!.completed();
      own!.mark("landed", landed);
      own!.mark("pulse", pulse);
      own!.mark("sending", token);
      own!.mark("queue", queue);
      // Each table is another one than the copy's of its name.
      own!.mark("dropped", JSON.stringify(Object.keys(now.tables)));
      own!.mark("base", randomUUID());
    });
    let failures = 0;
    const failed = Promise.withResolvers<never>();
    failed.promise.catch(() => {});
    copy = await BucketCopy.open({
      dir: beside,
      ledger: own,
      bucket,
      format: FOLDER_FORMAT_VERSION,
      ...(o.takeOver && { takeOver: o.takeOver }),
      ...(o.onPublished && { onPublished: o.onPublished }),
      restored: { id: token, snapshot: kept.id, at: new Date().toISOString(), ...left },
      onFailure(error) {
        if (++failures >= PUBLISH_FAILURES) failed.reject(error);
      },
    });
    signal.throwIfAborted();
    sent = true;
    await Promise.race([copy.publish(), failed.promise]);
  } catch (error) {
    await signs?.stop();
    await copy?.close();
    if (sent) {
      const { landed, pulse } = own!.marks();
      if (landed === token) return;
      // The change may have landed with its answer lost, or land still. A later change of the
      // copy by this folder lands only when it has not, and then it never will. The signs of life
      // sent meanwhile are this folder's.
      ledger.mark("landed", landed);
      ledger.mark("pulse", pulse);
      ledger.rebase();
      await letGo();
      if (!(await o.publish())) throw new Uncertain(error);
    }
    await rm(note, { force: true });
    throw error;
  } finally {
    target?.close();
    await copy?.close();
    own?.close();
    ledger.restoring = false;
    await letGo();
    await rm(beside, { recursive: true, force: true }).catch(() => {});
    alone.release();
  }
}

/** Deletes what a killed restore left in the folder. False while a program is restoring there. */
export async function clearRestoring(dir: string): Promise<boolean> {
  if (!holderEnded(dir, RESTORING)) return false;
  await rm(join(dir, RESTORING), { recursive: true, force: true });
  return true;
}

/** The tables' files that the folder has as well, and the bytes of the snapshot's other files. */
async function shared(dir: string, { files }: Manifest) {
  const here: string[] = [];
  let bytes = 0;
  await each(Object.entries(files), async ([name, [, size]]) => {
    const found = /^[^/]+\.lance\//.test(name) && !name.includes("/_versions/");
    if (found && (await stat(join(dir, name)).catch(() => undefined))?.size === size)
      here.push(name);
    else bytes += size;
  });
  return { here, bytes };
}

/** Links these files, so that they are neither downloaded nor there twice. */
async function linked(dir: string, beside: string, names: string[]) {
  await each(names, async (name) => {
    await mkdir(dirname(join(beside, name)), { recursive: true });
    // One that is gone meanwhile is downloaded.
    await link(join(dir, name), join(beside, name)).catch(() => {});
  });
}

/**
 * Takes a snapshot of the present state and answers the record it is of, with nothing committed
 * since: publishes and the copy's deletes are held off in `held`, and the ledger takes no write
 * while the note is there. The step lock is held already.
 */
async function keptNow(
  { token, dir, ledger, bucket, backups, signal }: RestoreOptions,
  note: string,
  held: { release(): unknown }[],
): Promise<Current> {
  for (let round = 1; round <= ROUNDS; round++) {
    const last = await backups.keepNow(signal);
    const locks: Held[] = [];
    try {
      locks.push(await lock(dir, "publish", { signal }));
      locks.push(await lock(dir, "delete", { signal }));
      const found = await readCurrent(bucket, signal);
      await writeFile(note, `${token}\n`, { flush: true });
      // In a transaction: a write that began before the note was there has ended.
      ledger.restoring = true;
      let all: boolean;
      try {
        all = ledger.write(() => ledger.lacking() === 0 && ledger.unpublished().through === 0);
      } finally {
        ledger.restoring = false;
      }
      if (
        all &&
        found &&
        isDeepStrictEqual(
          [found.record.tables, found.record.ledger],
          [last.record.tables, last.record.ledger],
        )
      ) {
        held.push(...locks.splice(0));
        return found.record;
      }
      await rm(note, { force: true });
    } finally {
      for (const one of locks.reverse()) one.release();
    }
  }
  throw new GroveIndexError("conflict", "The index kept changing, so it was not restored.", {
    hint: "Stop the other programs that write it, then try again.",
  });
}

interface State {
  store: LanceStore;
  ledger: Ledger;
}

/**
 * Takes out of the state to go back to what must not come back, and lists what is not in it. A
 * document that was removed since is removed there too, with its traces, also when its id is in use
 * again. Work that waited then and does not wait now is cancelled, as it was done or removed since.
 * With `bringBack` both stay. `path` is a file for the two lists of documents, which can be longer
 * than memory should hold.
 *
 * The ledger tells of an id in use again: by a removal of it that its rows still name, or by a save
 * that found no document of that id. Where it cannot tell, because documents were saved outside the
 * queue or the rows were forgotten, and anything was removed since, every document that was written
 * since counts as removed.
 */
export async function settle(
  now: State,
  then: State,
  path: string,
  bringBack: boolean,
): Promise<Pick<Restored, "notInIt" | "removedAgain" | "cancelled">> {
  const db = new DatabaseSync(path);
  try {
    db.exec("PRAGMA journal_mode = off; PRAGMA synchronous = off");
    for (const name of ["now", "old"]) {
      db.exec(
        `CREATE TABLE ${name}(collection TEXT, id TEXT, seq INTEGER, PRIMARY KEY (collection, id)) WITHOUT ROWID`,
      );
    }
    db.exec(
      "CREATE TABLE again(collection TEXT, id TEXT, PRIMARY KEY (collection, id)) WITHOUT ROWID",
    );
    const list = async (name: "now" | "old", store: LanceStore) => {
      const add = db.prepare(`INSERT OR REPLACE INTO ${name} VALUES (?, ?, ?)`);
      db.exec("BEGIN");
      for await (const { collection, id, seq } of store.everyDocument())
        add.run(collection, id, seq);
      db.exec("COMMIT");
    };
    /** What the index will hold once this work is done: the last thing asked for a document counts. */
    const ahead = (name: "now" | "old", work: ReturnType<Ledger["waiting"]>) => {
      const put = db.prepare(`INSERT OR REPLACE INTO ${name} VALUES (?, ?, ?)`);
      const patch = db.prepare(`UPDATE ${name} SET seq = ?3 WHERE collection = ?1 AND id = ?2`);
      const remove = db.prepare(`DELETE FROM ${name} WHERE collection = ? AND id = ?`);
      for (const { collection, id, seq, kind } of work)
        if (kind === "remove") remove.run(collection, id);
        else (kind === "put" ? put : patch).run(collection, id, seq);
    };
    const accepted = now.ledger.waiting();
    await list("now", now.store);
    ahead("now", accepted);
    await list("old", then.store);
    const waited = then.ledger.waiting();
    if (!bringBack) {
      const again = db.prepare(
        `INSERT OR IGNORE INTO again SELECT collection, id FROM old
         WHERE collection = ? AND id = ? AND seq < ?`,
      );
      db.exec("BEGIN");
      for (const { collection, id, seq, kind } of accepted)
        if (kind === "remove") again.run(collection, id, seq);
      for (const { collection, id, seq } of now.ledger.absences()) again.run(collection, id, seq);
      db.exec("COMMIT");
      // What waited then can have been written since, under its older number.
      const since = waited[0]?.seq ?? then.ledger.last() + 1;
      if (now.ledger.untold() >= since && now.ledger.removalMark() !== then.ledger.removalMark())
        db.exec(
          `INSERT OR IGNORE INTO again SELECT collection, id FROM old JOIN now USING (collection, id)
           WHERE now.seq IS NOT old.seq`,
        );
    }

    // Its own removals get numbers after every one of the index's, and so does each later save.
    then.ledger.atLeast(now.ledger.last());
    // What the index was still erasing goes on: the files can have it again.
    for (const removal of now.ledger.erasures<Removal>())
      then.ledger.erasure(removal.id, { ...removal, rewrittenAt: 0 });

    // A change of embedders that was going on then embeds nothing until somebody resumes it.
    const build = then.ledger.reindexing<ReindexDetails>();
    if (build?.details.reindex.open) then.ledger.steer(build.job, "paused");

    const waits = new Set(accepted.map(({ seq }) => seq));
    const cancelled = bringBack ? [] : waited.filter(({ seq }) => !waits.has(seq));
    if (cancelled.length) {
      then.ledger.cancel(cancelled.map(({ seq }) => seq));
      const id = randomUUID();
      then.ledger.erasure(id, {
        id,
        at: Date.now(),
        rewrittenAt: 0,
        exactFragments: true,
        fragments: {},
        vectors: [],
        media: [],
        unused: true,
        unusedIn: [...new Set(cancelled.map(({ collection }) => collection))],
        ids: {},
      });
    }

    let removedAgain = 0;
    if (!bringBack) {
      const gone = db.prepare(
        `SELECT collection, id FROM old WHERE NOT EXISTS
           (SELECT 1 FROM now WHERE now.collection = old.collection AND now.id = old.id)
         OR EXISTS
           (SELECT 1 FROM again WHERE again.collection = old.collection AND again.id = old.id)
         LIMIT ${BATCH}`,
      );
      const drop = db.prepare("DELETE FROM old WHERE collection = ? AND id = ?");
      for (let found = gone.all(); found.length; found = gone.all()) {
        const ids = new Map<string, string[]>();
        for (const { collection, id } of found as { collection: string; id: string }[]) {
          ids.set(collection, [...(ids.get(collection) ?? []), id]);
          drop.run(collection, id);
        }
        for (const [collection, paths] of ids)
          await then.store.batch(async () => {
            await then.store.removePaths(collection, paths);
            await then.store.removeSources(collection, paths);
          });
        removedAgain += found.length;
      }
    }
    const taken = new Set(cancelled.map(({ seq }) => seq));
    ahead(
      "old",
      waited.filter(({ seq }) => !taken.has(seq)),
    );
    const differs = `FROM now LEFT JOIN old USING (collection, id) WHERE old.seq IS NOT now.seq`;
    const saves = cancelled.filter(({ kind }) => kind !== "remove");
    // A document that was removed since is not named again.
    const there = db.prepare("SELECT 1 FROM now WHERE collection = ? AND id = ?");
    const named = saves.filter(({ collection, id }) => there.get(collection, id));
    return {
      notInIt: {
        count: Number(db.prepare(`SELECT count(*) AS n ${differs}`).get()!.n),
        ids: db
          .prepare(`SELECT collection, id ${differs} ORDER BY collection, id LIMIT ${NAMED}`)
          .all()
          .map(({ collection, id }) => ({ collection: String(collection), id: String(id) })),
      },
      removedAgain,
      cancelled: {
        count: saves.length,
        ids: named.slice(0, NAMED).map(({ collection, id }) => ({ collection, id })),
      },
    };
  } finally {
    db.close();
  }
}

/**
 * Makes an empty place in a bucket the copy of a new index with the state of a snapshot, with no
 * server: the files first, `current` last. A try that ended early goes on with what is there.
 */
export async function restoreInto(
  id: string,
  backup: Place,
  bucket: Bucket,
): Promise<{ snapshot: string; at: string; index: string }> {
  const { kept, manifest } = await readSnapshot(backup, id);
  const { files, record } = manifest;
  const there = new Set<string>();
  for await (const { key, size } of listS3Objects(bucket, "")) {
    if (key.startsWith("probe/")) continue;
    if (files[key]?.[1] !== size)
      throw new GroveIndexError(
        "store_settings_invalid",
        `The place for the restored index holds other objects, such as ${key}.`,
        { hint: "Give --copy a prefix that holds nothing." },
      );
    there.add(key);
  }
  // What this leaves when it is cut off is not a first publish's.
  await dropS3Object(bucket, FIRST);
  await probe(bucket);
  const from = viewOf(backup.bucket, manifest);
  const slot = slots(PARALLEL);
  await each(
    Object.entries(files).filter(([name]) => !there.has(name)),
    ([name, [, size]], closed) =>
      slot(async () => {
        const path = join(backup.passing, randomUUID());
        try {
          await download(from, name, path, { size, closed });
          // The transfers of a large file's parts take turns of their own.
          const sent = { slot: slots(PARALLEL), closed, check: true };
          await create(bucket, { key: name, size, from: path }, sent);
        } finally {
          await rm(path, { force: true });
        }
      }),
  );
  // What else the record says is about the servers of the index it was taken of.
  const { format, tables, erasures, ledger } = record;
  const { through: _, ...base } = ledger;
  const index = randomUUID();
  const made: Current = {
    format,
    mark: randomUUID(),
    index,
    tables,
    ledger: base,
    ...(erasures && { erasures }),
  };
  const { landed } = await swapRecord<Current>(bucket, "current", JSON.stringify(made), undefined);
  if (!landed)
    throw new GroveIndexError("conflict", "Another program wrote an index to the place meanwhile.");
  return { snapshot: kept.id, at: new Date(kept.at).toISOString(), index };
}
