/** The state of an open index folder: its settings, its ledger and its step lock. */
import { AsyncLocalStorage } from "node:async_hooks";
import { connectFolder, refuseNetworkDrive, syncFolders } from "../durable.ts";
import type { FolderCopy } from "../folder-copy.ts";
import { Ledger } from "../ledger.ts";
import { type Held, lock, tryLock } from "../ledger-lock.ts";
import { checkDeadline, endSignal } from "../deadline.ts";
import { existsSync } from "node:fs";
import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import type * as Lance from "@lancedb/lancedb";
import { GroveIndexError } from "../errors.ts";
import { TableReads } from "../table-reads.ts";
import { FOLLOWING, notWriter } from "../index-format.ts";
import { type OnBeside, type OnUpkeep, staged, type UpkeepWork } from "../telemetry.ts";
import type { SourceRow, Store } from "../store.ts";
import { DROPPING, HAS, type LanceModules, type LanceStoreOptions, tableLayout } from "./layout.ts";
import { sharedSession } from "./session.ts";

export abstract class LanceFolder {
  // Defined by the subjects that build on this one.
  protected abstract highestSeq(): Promise<number>;
  protected abstract quiet<T>(work: () => Promise<T>, upkeep?: Held | "waiting"): Promise<T>;

  readonly pendingHashes: NonNullable<Store["pendingHashes"]> = new WeakMap();
  readonly dir: string;
  protected readonly m: LanceModules;
  readonly layout: ReturnType<typeof tableLayout>;
  protected db: Lance.Connection | undefined;
  protected tables = new Map<string, Lance.Table>();
  /**
   * The collections known to live in this store's tables: they hold documents, or a rebuild has
   * begun to fill them. Every write asks.
   */
  readonly settled = new Set<string>();
  protected readonly options: Pick<LanceStoreOptions, "lockTimeoutMs" | "diskLimit" | "freeBytes">;
  protected readonly given: LanceStoreOptions;

  /** The folder's copy in a bucket, when this program publishes it. */
  copy?: FolderCopy;
  /** Told when each upkeep of the folder and each publish of its copy begins and is over. */
  onBeside?: OnBeside;
  /** Told what each upkeep of the folder did. */
  onUpkeep?: OnUpkeep;
  /** Called when an upkeep that `began` then is over. */
  protected tended(began: number, did: UpkeepWork[]): void {
    if (did.length) this.onUpkeep?.(performance.now() - began, did);
  }

  /**
   * Where a save waits for the folder's copy: the version of each table that the copy holds. A
   * search reads these, so it never shows what a lost disk would take away again.
   */
  protected pins?: Map<string, number>;
  /** The handles searches read through, each at the version it was last moved to. */
  protected readonly shown = new Map<
    string,
    { t: Lance.Table; version?: number; moving: Promise<void> }
  >();
  protected readonly showing = new AsyncLocalStorage<true>();

  protected book?: Promise<Ledger>;

  /**
   * The folder's ledger. A read of a folder that has none yet gets nothing and makes nothing; a
   * write makes it, and a ledger that is new beside documents goes on from their numbers.
   */
  async ledger(write: true): Promise<Ledger>;
  async ledger(write?: boolean): Promise<Ledger | undefined>;
  async ledger(write = false): Promise<Ledger | undefined> {
    if (!this.book && !write && !existsSync(join(this.dir, "ledger.db"))) return undefined;
    // Whoever asks first, the ledger goes on from the newest rows.
    this.book ??= this.showing.exit(async () => {
      const book = await this.bare();
      this.opening = true;
      try {
        book.atLeast(await this.highestSeq());
        return book;
      } finally {
        this.opening = false;
      }
    });
    this.book.catch(() => {
      this.book = undefined;
    });
    return this.book;
  }

  protected opened?: Promise<Ledger>;
  /** The same, once it is open. */
  protected open?: Ledger;

  /** The ledger before the documents are read, for what must work in a folder with damage. */
  protected bare(): Promise<Ledger> {
    this.opened ??= (async () => {
      await mkdir(this.dir, { recursive: true });
      await refuseNetworkDrive(this.dir);
      if (this.closed) throw new GroveIndexError("unavailable", "The index was closed.");
      // It would be an index of its own in the folder of a server that stands by.
      if (!existsSync(join(this.dir, "ledger.db")) && existsSync(join(this.dir, FOLLOWING)))
        throw notWriter();
      return (this.open = new Ledger(this.dir));
    })();
    this.opened.catch(() => {
      this.opened = undefined;
    });
    return this.opened;
  }

  /** Whether the ledger is being opened, which reads the documents table. */
  private opening = false;

  /**
   * Whether the folder has had this table since its last reset. Then a missing one is damage: its
   * documents are lost, and nothing dropped it on purpose.
   */
  protected async has(name: string): Promise<boolean> {
    if (name !== this.layout.rowsName || this.opening) return false;
    return (await this.ledger())?.facts(HAS).includes(name) ?? false;
  }

  /** Whether a reset is dropping this table, or was killed while it did. */
  protected async dropping(name: string): Promise<boolean> {
    if (!existsSync(join(this.dir, "ledger.db"))) return false;
    return (await this.bare()).facts(DROPPING).includes(name);
  }

  /** Finishes the drop of tables that a reset was killed in. Called with the step lock held. */
  private async finishDrops(upkeep?: Held | "waiting"): Promise<void> {
    if (!existsSync(join(this.dir, "ledger.db"))) return;
    const ledger = await this.bare();
    if (!ledger.facts(DROPPING).length) return;
    await this.quiet(async () => {
      const names = ledger.facts(DROPPING);
      for (const name of names) {
        this.tables.delete(name);
        this.unshow(name);
        await rm(join(this.dir, `${name}.lance`), { recursive: true, force: true });
      }
      await syncFolders(this.dir, this.dir);
      this.db = undefined;
      ledger.write(() => {
        for (const name of names) ledger.fact(DROPPING + name, false);
        ledger.dropped(names);
      });
    }, upkeep);
  }

  /**
   * A table that is dropped is shown by no search from then on. Like every table the store lets
   * go of while it runs, it is not closed: LanceDB refuses to close a table that a search reads.
   */
  protected unshow(name: string) {
    this.pins?.delete(name);
    this.shown.delete(name);
  }

  /** How long a write waits for another program's step, in milliseconds. */
  get lockTimeoutMs(): number {
    return this.options.lockTimeoutMs ?? 60_000;
  }

  /** Waits for a lock of the folder, no longer than the running call may. */
  protected waited(name: "step" | "upkeep", signal = endSignal(), work?: string): Promise<Held> {
    return lock(this.dir, name, { timeoutMs: this.lockTimeoutMs, signal, work });
  }

  /** The step lock this store holds. Two while a long write breathes and the upkeep has it. */
  private readonly slots: { held: Held }[] = [];

  protected get slot(): { held: Held } | undefined {
    return this.slots.at(-1);
  }

  /**
   * Takes the folder's step lock, which the operating system holds: one program writes at a time,
   * and a killed one frees it at once. Fails with `store_locked` after the lock timeout.
   */
  async hold(o: { signal?: AbortSignal } = {}): Promise<{ release(): Promise<void> }> {
    await mkdir(this.dir, { recursive: true });
    return this.took(await staged("lock", () => this.waited("step", o.signal)));
  }

  /** Only hand a step to its caller once the previous writer's drops are complete. */
  private async recoverStep(held: Held, upkeep?: Held | "waiting"): Promise<Held> {
    try {
      await this.finishDrops(upkeep);
    } catch (error) {
      held.release();
      throw error;
    }
    return held;
  }

  /**
   * A read of the index without the step lock: a search, or what a save, a patch or a removal
   * reads before it is queued. A reset or a rebuild drops tables under that lock, and a read can
   * fail on them: it is made once more when the lock is free, and again for each reset that began
   * since. A read that fails with no reset in between fails.
   */
  async steady<T>(read: () => Promise<T>): Promise<T> {
    for (let resets: number | undefined; ; ) {
      try {
        return await read();
      } catch (error) {
        if (error instanceof GroveIndexError) throw error;
        // A folder that is refused, or that nothing was saved to, is left as it is: no ledger is
        // made in it.
        const ledger = await this.ledger();
        if (!ledger || resets === ledger.resets()) throw error;
        await (await this.hold()).release();
        resets = ledger.resets();
      }
    }
  }

  /** As `hold`, or nothing when another program holds the lock or waits for it. */
  async tryHold(work?: string, upkeep?: Held): Promise<{ release(): Promise<void> } | undefined> {
    await mkdir(this.dir, { recursive: true });
    const held = tryLock(this.dir, "step", work);
    return held && this.took(held, upkeep);
  }

  protected async took(held: Held, upkeep?: Held | "waiting") {
    const slot = { held: await this.recoverStep(held, upkeep) };
    this.slots.push(slot);
    return {
      release: async () => {
        const at = this.slots.indexOf(slot);
        if (at >= 0) this.slots.splice(at, 1);
        slot.held.release();
      },
    };
  }

  /** Between two batches of a long write: lets a program that waits for the lock take its step. */
  async breathe(): Promise<void> {
    const { slot } = this;
    if (!slot) return;
    slot.held.release();
    // Nothing is held while it waits.
    slot.held = { release() {} };
    slot.held = await this.recoverStep(await this.waited("step"));
  }

  /** The name of the table that holds the documents. */
  get documentsTable(): string {
    return this.layout.rowsName;
  }

  protected constructor(dir: string, m: LanceModules, options: LanceStoreOptions) {
    this.dir = dir;
    this.m = m;
    const origin = {
      embedders: options.embedders.map(({ id, revision, dimension }) => ({
        id,
        revision,
        dimension,
      })),
      fields: options.fields,
    };
    this.layout = tableLayout(origin);
    this.given = options;
    const { lockTimeoutMs, diskLimit, freeBytes } = options;
    this.options = { lockTimeoutMs, diskLimit, freeBytes };
  }

  protected async connection(): Promise<Lance.Connection> {
    checkDeadline();
    const { lancedb } = this.m;
    if (this.db) return this.db;
    const { tables } = this;
    const db = await connectFolder(lancedb, this.dir, sharedSession(lancedb));
    // The tables can have been replaced meanwhile: the next call then connects afresh.
    if (tables === this.tables) this.db = db;
    checkDeadline();
    return db;
  }

  /** What was read of each open table: documents by key, the text of its records, and the ids of cached vectors. */
  protected readonly tableReads = new WeakMap<
    Lance.Table,
    {
      held: TableReads<{ source: SourceRow; seq: number }>;
      records: TableReads<string>;
      cached: TableReads<bigint>;
    }
  >();

  /** Set once the server writes the folder with other embedders, through another store. */
  retired = false;
  protected closed = false;

  protected folderOf(name: string): string {
    return join(this.dir, `${name}.lance`);
  }
  /** Set by a start that restored a damaged folder from its copy, until all of it was read. */
  unproven = false;
}
