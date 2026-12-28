/**
 * An index folder's side of its copy in a bucket, for a program that has the bucket's settings. A
 * save is answered from the disk and published after the answer; a removal waits for its publish.
 * What other programs on the folder left unpublished goes up on a timer. A folder that finds
 * another's mark in the bucket was replaced: it publishes nothing more and takes no saves.
 */
import { randomUUID } from "node:crypto";
import { existsSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { AsyncLocalStorage } from "node:async_hooks";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import { S3Client } from "@aws-sdk/client-s3";
import {
  type Applied,
  adopt,
  askRepair,
  type Bucket,
  BucketCopy,
  claim,
  FIRST,
  follow,
  holdsOlderIndex,
  OWN,
  otherSetting,
  putFirst,
  readable,
  readCurrent,
  repairAsked,
  repairDone,
  Replaced,
  restoreOwned,
  takesOver,
  versionsOf,
  type Writing,
} from "./bucket-copy.ts";
import { Backups } from "./backup.ts";
import { privateFolder, syncFolders } from "./durable.ts";
import { GroveIndexError } from "./errors.ts";
import type { Restored } from "./contract/backup.ts";
import type { LanceStore } from "./lance-store.ts";
import type { Removal } from "./removal.ts";
import { clearRestoring, restoreInto, restoreSnapshot, Uncertain } from "./restore.ts";
import {
  ADOPTING,
  FOLDER_FORMAT_VERSION,
  FOLLOWING,
  PUBLISHED,
  REPAIRING,
  repairNoted,
  RESTORED,
  RESTORING,
  TRIED,
} from "./index-format.ts";
import { endSignal } from "./deadline.ts";
import { copyRequests } from "./metrics.ts";
import { type OnPublished, operation, staged } from "./telemetry.ts";
import { Ledger } from "./ledger.ts";
import { type Held, ownFolder, serveFolder } from "./ledger-lock.ts";
import { type ObjectStoreSettings, settingsInvalid, storageOptions } from "./open-store.ts";
import { dropS3Object, listS3Objects } from "./s3-request.ts";
import {
  checkFolderIndex,
  dropNoted,
  dropUnused,
  Leftovers,
  ownTables,
  pulsing,
  Silence,
} from "./take-over.ts";

/** Where snapshots are kept, how often one is taken by itself, and for how long each is kept. */
export type BackupSettings = PlaceSettings & { everyMs?: number; keepMs?: number };

type PlaceSettings = ObjectStoreSettings & { env?: Record<string, string | undefined> };

/** Where a folder's copy is kept: an `s3://bucket/prefix` address, its endpoint and credentials. */
export type CopySettings = PlaceSettings & {
  /**
   * A save is in the copy before it is answered, and a search shows it only then. For a disk that
   * does not outlive its server: a start takes the copy over and makes the folder what it holds.
   */
  savedInCopy?: boolean;
  /** Set where a second server takes the copy over by itself: every save then waits for the copy. */
  takeOver?: Writing & {
    /** Whether this server can save now. One that cannot sends no sign of life. */
    able: () => Promise<boolean>;
    /** Told once another server has taken the copy over from this one. */
    onReplaced: (error: unknown) => void;
  };
  /** A takeover by this server, which has no `takeOver`, ends that others take over by themselves. */
  endsTakeOver?: boolean;
  /** Told what each publish of the copy sent, once it is over. */
  onPublished?: OnPublished;
  /** Where the program that publishes the copy keeps snapshots of it, and how often it takes one. */
  backup?: BackupSettings;
};

/** How often a folder looks for what another program left unpublished, and a follower for a new record. */
const LOOK_MS = 1_000;
/** How long many callers wait for an answer: MCP clients and proxies give up then. */
const CALLER_MS = 60_000;
/**
 * How long a save waits for the copy, counted from when its call began: with its other work, less
 * than its caller waits for an answer.
 */
const CONFIRM_MS = 45_000;
/** What a save whose other work took most or all of that still waits, while its caller does. */
const LEAST_MS = 5_000;
/** When such a wait ends at the latest, counted the same way: the answer has to reach the caller. */
const ANSWER_MS = CALLER_MS - 3_000;
/** How long a start waits for its first publish. */
const START_MS = 60_000;
/** How often a takeover tries to swap `current` before a writer that keeps changing it. */
const CLAIMS = 20;
/** How long a takeover downloads before its swap, to have less left after it. */
const CATCH_UP_MS = 10_000;
/** One save's wait for the copy: when it ends, set as it begins. All that the save waits for shares it. */
export type CopyWait = { until?: number };
/**
 * When a save that waits for the copy from now on gives up. One whose call has run for longer than
 * many callers wait has a caller that waits longer, and gets the whole time from now.
 */
function giveUpAt(): number {
  const now = performance.now();
  const began = operation()?.startedAt ?? now;
  if (now - began >= CALLER_MS) return now + CONFIRM_MS;
  return Math.max(began + CONFIRM_MS, Math.min(now + LEAST_MS, began + ANSWER_MS));
}
/** How long a follower keeps a file the copy no longer names, for the searches still reading it. */
const KEEP_MS = 2 * 60_000;
/** How long the first searches after a takeover have the processor and the bucket for themselves. */
const FIRST_MS = 10_000;
/** How long after a round of deletes that did not end well the next one comes. */
const TIDY_MS = 60_000;
/**
 * How far a publish has to be for its caller: the copy holds the work, or has also let go of the
 * files it no longer names, or of every file that nothing names.
 */
type Until = "landed" | "deleted" | "tidied";
/** How far the publish after a save has to be: a removal can have to wait for the deletes too. */
export type Confirmed = Exclude<Until, "tidied">;

/** The client reports a failed upload through its error. Its own lines on the console say it twice. */
const quiet = { trace() {}, debug() {}, info() {}, warn() {}, error() {} };

function decodeAddress(uri: string, value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    throw new GroveIndexError(
      "store_settings_invalid",
      `Invalid percent encoding in ${uri}. Write a % in a folder's name as %25.`,
      { details: { uri } },
    );
  }
}

function copyTarget(settings: PlaceSettings, what: string) {
  const root = URL.parse(settings.uri);
  const endpoint = settings.options?.endpoint ? URL.parse(settings.options.endpoint) : undefined;
  const local = endpoint && ["127.0.0.1", "localhost", "[::1]"].includes(endpoint.hostname);
  if (
    root?.protocol !== "s3:" ||
    !root.hostname ||
    (settings.options?.endpoint &&
      endpoint?.protocol !== "https:" &&
      !(endpoint?.protocol === "http:" && local))
  )
    throw settingsInvalid(
      `The ${what} needs an s3://bucket/prefix address and an https endpoint.`,
      {
        uri: settings.uri,
      },
    );
  const path = decodeAddress(settings.uri, root.pathname);
  let start = 0;
  let end = path.length;
  while (path[start] === "/") start++;
  while (end > start && path[end - 1] === "/") end--;
  const prefix = path.slice(start, end);
  const target: Bucket["target"] = (key) => ({
    Bucket: root.hostname,
    Key: prefix ? `${prefix}/${key}` : key,
  });
  // S3 appends the bucket to a slash-terminated endpoint path.
  if (endpoint && !endpoint.pathname.endsWith("/")) endpoint.pathname += "/";
  return {
    target,
    endpoint: endpoint ? endpoint.origin + endpoint.pathname + endpoint.search : undefined,
  };
}

/** The bucket a copy's settings name. One client serves the program's whole life. */
export function copyBucket(settings: PlaceSettings, what = "copy"): Bucket & { close(): void } {
  const options = storageOptions(settings, settings.env ?? process.env);
  const { target, endpoint } = copyTarget(settings, what);
  const client = new S3Client({
    ...(endpoint && { endpoint, forcePathStyle: true }),
    region: options.region ?? "us-east-1",
    ignoreConfiguredEndpointUrls: true,
    credentials: {
      accessKeyId: options.aws_access_key_id!,
      secretAccessKey: options.aws_secret_access_key!,
      ...(options.aws_session_token && { sessionToken: options.aws_session_token }),
    },
    logger: quiet,
  });
  // Behind the client's own retries, so that each try counts.
  client.middlewareStack.add(
    (next, { commandName }) =>
      (args) => {
        copyRequests.add({ operation: String(commandName).replace(/Command$/, "") });
        return next(args);
      },
    { step: "finalizeRequest", priority: "low", name: "countRequests" },
  );
  return {
    client,
    target,
    close: () => client.destroy(),
  };
}

/** Whether one of two places lies in the other. */
function within(a: PlaceSettings, b: PlaceSettings): boolean {
  const left = copyTarget(a, "copy");
  const right = copyTarget(b, "place for snapshots");
  if (left.endpoint !== right.endpoint) return false;
  const copy = left.target("");
  const backup = right.target("");
  return (
    copy.Bucket === backup.Bucket &&
    (copy.Key.startsWith(backup.Key) || backup.Key.startsWith(copy.Key))
  );
}

/** The place of a copy's snapshots, when the settings name one. */
function backupBucket(settings: CopySettings): ReturnType<typeof copyBucket> | undefined {
  if (!settings.backup) return undefined;
  const { everyMs: _every, keepMs: _keep, ...place } = settings.backup;
  apart(settings, place);
  return copyBucket({ env: settings.env, ...place }, "place for snapshots");
}

/** What `status()` says of a folder's copy. */
export interface CopyStatus {
  /** False when another server has taken the copy over: this one takes no saves. */
  writer: boolean;
  /** The saves, patches and removals made here that the copy does not hold yet. */
  lacking: number;
  /** Whether this server is sending to the bucket now: a publish, or the deletes that follow one. */
  publishing: boolean;
  /** Why the last publish failed, while it is tried again. */
  error?: { code: string; message: string };
  /** The last time the index went back to a snapshot, and what is not in it since. */
  restored?: Restored;
}

const shown = (error: unknown) =>
  error instanceof GroveIndexError
    ? { code: error.code, message: error.message }
    : { code: "unavailable", message: error instanceof Error ? error.message : String(error) };

export class FolderCopy {
  private readonly dir: string;
  private readonly ledger: Ledger;
  private readonly bucket: ReturnType<typeof copyBucket>;
  /** The snapshots of the copy, where this program takes them. */
  backups?: Backups;
  private backupBucket?: { close(): void };
  private opened?: Promise<BucketCopy>;
  private copy?: BucketCopy;
  /** Set once another folder's mark was found in the bucket. */
  private replaced = false;
  /** Whether the place can still say that no publish has landed there. */
  private first = true;
  private failure?: unknown;
  /** Told at the first failure of the publish they wait for. */
  private readonly doubts = new Set<() => void>();
  private reaching = 0;
  private timer?: NodeJS.Timeout;
  private signs?: NodeJS.Timeout;
  /** Says that this server runs, while others go by what it has published. */
  private serving?: Held;
  private readonly takeOver?: CopySettings["takeOver"];
  /** Whether a save is answered, and shown by a search, only once the copy has it. */
  readonly savedInCopy: boolean;
  /** Told the version of each table that the copy holds, each time that is known anew. */
  private readonly shows?: (versions: Map<string, number>) => void;
  /** Told when each publish begins, and through what it answers when that is over. */
  private readonly published?: () => (seconds?: number) => void;
  /** Told what each publish of the copy sent, once it is over. A server sets it on an open one too. */
  onPublished?: OnPublished;
  /** The mark of the record that was last told. */
  private shown?: string;
  /** What the other programs of the folder were last told. */
  private said?: string;

  private constructor(
    dir: string,
    ledger: Ledger,
    settings: CopySettings,
    shows?: (versions: Map<string, number>) => void,
    published?: () => (seconds?: number) => void,
  ) {
    this.published = published;
    this.dir = dir;
    this.ledger = ledger;
    this.bucket = copyBucket(settings);
    this.takeOver = settings.takeOver;
    this.onPublished = settings.onPublished;
    this.savedInCopy = settings.savedInCopy === true;
    this.shows = settings.savedInCopy ? shows : undefined;
  }

  /**
   * Opens the copy of the folder `dir`. A folder whose copy never landed publishes only into a
   * place that holds nothing: a copy there belongs to another folder, and is taken over by the
   * adopt command alone, never by a start, and other objects there would be deleted as files
   * that nothing names. A folder that has published starts also while the bucket cannot be
   * reached, and catches up later.
   *
   * With `savedInCopy` the bucket must answer, and `shows` is told what the copy holds then and
   * after every publish. The folder is published before the start is over, unless it was just made
   * what the copy holds: its own base of the ledger then comes with the first save or snapshot, or
   * after a while without one, and the deletes after it beside the searches.
   */
  static async open(
    dir: string,
    ledger: Ledger,
    settings: CopySettings,
    shows?: (versions: Map<string, number>) => void,
    published?: () => (seconds?: number) => void,
  ): Promise<FolderCopy> {
    if (existsSync(join(dir, RESTORING))) await clearRestoring(dir);
    const own = new FolderCopy(dir, ledger, settings, shows, published);
    const landed = () => ledger.marks().landed !== undefined;
    try {
      await own.connect();
    } catch (error) {
      const passes = !(error instanceof GroveIndexError) || error.code === "unavailable";
      if (!passes || !landed() || own.savedInCopy) {
        own.close();
        throw error;
      }
      own.failure = error;
    }
    if (own.replaced && !landed()) {
      own.close();
      throw new GroveIndexError(
        "store_settings_invalid",
        `The bucket holds a copy of an index, and the folder ${dir} is not its writer.`,
        {
          hint: "To keep the folder's index, give --copy a prefix that holds nothing. To take the copy over after its writer is lost, run `gidx adopt` with an empty folder. To search it beside its writer, start the server with --follow.",
        },
      );
    }
    if (!landed()) {
      try {
        // A folder that began its first publish and was killed finds its own files there. So may
        // one with a new disk, whose place says that no publish has landed there.
        const began = ledger.copied();
        let first = false;
        let other: string | undefined;
        for await (const { key } of listS3Objects(own.bucket, "")) {
          if (key === FIRST) first = true;
          else if (!OWN.test(key)) other = key;
          else if (!began && !key.startsWith("probe/")) other ??= key;
        }
        if (other !== undefined && !(first && OWN.test(other)))
          throw new GroveIndexError(
            "store_settings_invalid",
            `The place for the copy holds objects that are not this index's, such as ${other}.`,
            {
              hint: "Give --copy a prefix that holds nothing: the copy deletes what it does not name.",
            },
          );
        if (!first && !began) await putFirst(own.bucket);
      } catch (error) {
        own.close();
        throw error;
      }
      // From here on every save is counted until the copy has it, the first one included.
      if (!ledger.copied()) ledger.mark("base", randomUUID());
    }
    if (own.takeOver) {
      try {
        own.serving = serveFolder(dir);
      } catch (error) {
        own.close();
        throw error;
      }
      own.signs = setInterval(() => void own.sign(), LOOK_MS);
      own.signs.unref();
    } else rmSync(join(dir, PUBLISHED), { force: true });
    if (own.savedInCopy) {
      try {
        const { taken, sending } = ledger.marks();
        const same = taken !== undefined && sending === undefined && !ledger.lacking();
        if (same && !own.replaced && own.copy?.record) {
          own.show(own.copy);
          own.tidyAt = performance.now() + FIRST_MS;
        } else await own.confirmed({ until: performance.now() + START_MS }, "deleted");
      } catch (error) {
        own.close();
        throw error;
      }
    }
    if (settings.backup) {
      try {
        own.backups = own.backup(settings, settings.backup);
      } catch (error) {
        own.close();
        throw error;
      }
      own.backups.start();
    }
    own.timer = setInterval(() => own.look(), LOOK_MS);
    own.timer.unref();
    return own;
  }

  private backup(settings: CopySettings, { everyMs, keepMs }: BackupSettings): Backups {
    const bucket = backupBucket(settings)!;
    this.backupBucket = bucket;
    return new Backups({
      bucket,
      ...(everyMs !== undefined && { everyMs }),
      ...(keepMs !== undefined && { keepMs }),
      source: {
        dir: this.dir,
        ledger: this.ledger,
        bucket: this.bucket,
        admit: () => this.admit(),
        reach: () => this.reach(),
      },
    });
  }

  /** The bucket's copy, opened once the bucket can be reached, and whether this folder writes it. */
  private connect(): Promise<BucketCopy> {
    this.opened ??= (async () => {
      const copy = await BucketCopy.open({
        dir: this.dir,
        ledger: this.ledger,
        bucket: this.bucket,
        format: FOLDER_FORMAT_VERSION,
        onFailure: (error) => this.failed(error),
        ...(this.published && { onPublish: this.published }),
        onPublished: (sent) => this.onPublished?.(sent),
        ...(this.takeOver && { takeOver: { url: this.takeOver.url } }),
      });
      try {
        if (!(await copy.writes())) this.replaced = true;
      } catch (error) {
        copy.close();
        throw error;
      }
      this.copy = copy;
      return copy;
    })();
    this.opened.catch(() => {
      this.opened = undefined;
    });
    return this.opened;
  }

  private failed(error: unknown) {
    if (error instanceof Replaced) {
      if (!this.replaced) this.takeOver?.onReplaced(error);
      this.replaced = true;
    } else this.failure = error;
    for (const told of this.doubts) told();
  }

  /** On a timer where a second server takes over by itself: the sign of life, when one is due. */
  private async sign() {
    try {
      if (!this.replaced) await this.copy?.pulse(this.takeOver!.able);
    } catch (error) {
      // One that did not get through is sent again at its next time.
      if (error instanceof Replaced) this.failed(error);
    }
  }

  /** Whether another server has taken the copy over. */
  get isReplaced(): boolean {
    return this.replaced;
  }

  /** Refuses a save once the folder was replaced, and says how many the copy lacks. */
  admit() {
    if (!this.replaced) return;
    const lacking = this.ledger.lacking();
    throw new GroveIndexError(
      "store_locked",
      "Another server has taken over this index's copy in the bucket, so this one takes no saves.",
      {
        hint: `Send saves to the server that writes the index now. The copy did not confirm ${lacking} saves made here, and may still hold the last of them. Sending them again is safe.`,
        details: { lacking },
      },
    );
  }

  status(): CopyStatus {
    return {
      writer: !this.replaced,
      lacking: this.ledger.lacking(),
      publishing: this.reaching > 0 || this.tidying !== undefined,
      ...(!this.replaced && this.failure !== undefined && { error: shown(this.failure) }),
      ...(this.copy?.record?.restored && { restored: this.copy.record.restored }),
    };
  }

  /** While the index goes back to a snapshot: what is saved from here on would be in neither state. */
  private restoring = false;

  /** Refuses a save as `admit` does, and while the index goes back to a snapshot. */
  admitSave() {
    this.admit();
    if (this.restoring)
      throw new GroveIndexError("unavailable", "The index is going back to a snapshot.", {
        hint: "Send it again once the server has started again.",
        details: { retryAfterMs: 5_000 },
      });
  }

  /**
   * Begins to set the index back to a snapshot, by its id or `latest`, and answers once that can be
   * done. `ended` answers when it is, or when it is not known here: `store` is then no longer the
   * index, and a new start makes the folder what the copy holds. It fails when nothing changed.
   */
  async restore(
    store: LanceStore,
    id: string,
    { bringBack = false }: { bringBack?: boolean } = {},
  ): Promise<{ id: string; snapshot: string; ended: Promise<void> }> {
    const backups = this.backups!;
    const token = randomUUID();
    const begun = Promise.withResolvers<string>();
    const ended = backups
      .during(token, (signal) =>
        restoreSnapshot(id, {
          token,
          bringBack,
          store,
          dir: this.dir,
          ledger: this.ledger,
          bucket: this.bucket,
          backups,
          begun: begun.resolve,
          refuse: () => {
            this.restoring = true;
          },
          publish: () => this.reach(),
          signs: () => this.copy!.signs(),
          ...(this.onPublished && { onPublished: this.onPublished }),
          ...(this.takeOver && { takeOver: { url: this.takeOver.url } }),
          signal,
        }),
      )
      .catch((error) => {
        begun.reject(error);
        if (error instanceof Uncertain) return;
        this.restoring = false;
        if (error instanceof Replaced) this.failed(error);
        throw error;
      });
    ended.catch(() => {});
    return { id: token, snapshot: await begun.promise, ended };
  }

  /**
   * After a removal by id, or of a whole collection: has the copy forget these names where it lists
   * what a restore left out, also of documents the index does not hold. Until its next publish the
   * removal is not complete.
   */
  async forget(collection: string, ids: string[] | undefined): Promise<void> {
    if (!this.lists((one) => one.collection === collection && (!ids || ids.includes(one.id))))
      return;
    this.ledger.write(() => {
      this.ledger.mark("forget", randomUUID());
      this.ledger.rebase();
    });
    if (this.savedInCopy) await this.confirmed(undefined, "deleted");
    else await this.reach();
  }

  private lists(which: (one: { collection: string; id: string }) => boolean): boolean {
    const { notInIt, cancelled } = this.copy?.record?.restored ?? {};
    return [...(notInIt?.ids ?? []), ...(cancelled?.ids ?? [])].some(which);
  }

  /** Whether the list of what a restore left out can name a document of these removals. */
  names(removals: Removal[]): boolean {
    // Without the record it is not known.
    if (!this.copy?.record) return true;
    return removals.some(
      ({ replaced, ids, unused, unusedIn }) =>
        !replaced &&
        this.lists(({ collection, id }) =>
          ids
            ? ids[collection]?.includes(id) === true
            : unused && (!unusedIn || unusedIn.includes(collection)),
        ),
    );
  }

  /**
   * Whether the copy lacks something this folder has, or holds files it is to delete. Where a save
   * waits for the copy, it publishes its own work: the timer then looks for what is done and not
   * published, and for a publish of another program that searches here do not show yet. Deletes
   * that go on already need no publish: one would send what a save has written so far, and the
   * save would then wait for a second one.
   */
  private behind(): boolean {
    const { sending, base, dropped, landed, taken } = this.ledger.marks();
    return (
      (this.savedInCopy
        ? this.ledger.lacking() > 0 || landed !== this.shown
        : this.ledger.unpublished().through > 0) ||
      [sending, base, dropped].some((mark) => mark !== undefined) ||
      this.untidy(taken) ||
      (!this.copy?.deleting && this.ledger.deletes().length > 0)
    );
  }

  /** On the timer: what another program of the folder committed, and what a failed try left. */
  private look() {
    if (this.reaching || this.tidying || this.replaced) return;
    try {
      if (this.behind()) this.soon();
    } catch {
      // The ledger is busy or closed; the next look asks again.
    }
  }

  /** Once the place holds a copy, this one or another. What fails here is done by the next publish. */
  private async notFirst() {
    if (this.first)
      await dropS3Object(this.bucket, FIRST).then(
        () => (this.first = false),
        () => {},
      );
  }

  /**
   * Answers whether the copy has let go of all that nothing names, where that was asked for. A
   * caller that waits only until it `landed` leaves the deletes to go on beside it.
   */
  private async publish(until: Until): Promise<boolean> {
    const copy = await this.connect();
    if (this.replaced) throw new Replaced();
    // After an erasure the copy gets a new base, and lets go of every file nothing names. So it
    // does after a takeover, of what the writer before still had to delete.
    const { base, taken } = this.ledger.marks();
    try {
      await copy.publish();
    } catch (error) {
      if (error instanceof Replaced) await this.notFirst();
      throw error;
    }
    await this.notFirst();
    this.show(copy);
    if (until === "tidied") return this.tidied(copy);
    if (base !== undefined || this.untidy(taken)) this.tidySoon(copy, base !== undefined);
    // Also those that another publish began: its base can hold this caller's work.
    if (until === "deleted") await this.tidying;
    return true;
  }

  /** When the deletes are due again: set as a round begins, until one has let go of everything. */
  private tidyAt?: number;

  /** Whether the bucket can hold files that nothing names, and it is time to delete them. */
  private untidy(taken: string | undefined): boolean {
    return (
      (taken !== undefined || this.tidyAt !== undefined) && performance.now() >= (this.tidyAt ?? 0)
    );
  }

  /** The deletes that go on beside the saves that asked for them. A removal can wait for them. */
  private tidying?: Promise<void>;
  private tidyAgain = false;

  /** Has the deletes go on beside the caller. With `anew`, those that run do not count for it. */
  private tidySoon(copy: BucketCopy, anew: boolean) {
    this.tidyAgain ||= anew;
    if (this.tidying) return;
    this.tidying = (async () => {
      do {
        this.tidyAgain = false;
        await this.tidied(copy);
      } while (this.tidyAgain);
    })().finally(() => {
      this.tidying = undefined;
    });
    // Whoever waits for them gets the error too.
    this.tidying.catch((error) => this.failed(error));
  }

  /** Has the copy let go of every file that nothing names, and answers whether it could. */
  private async tidied(copy: BucketCopy): Promise<boolean> {
    this.tidyAt = performance.now() + TIDY_MS;
    const { taken } = this.ledger.marks();
    await copy.deleted();
    // Nothing is deleted while another swap may hold: the next round asks again.
    const tidied = await copy.tidy();
    if (tidied) {
      this.tidyAt = undefined;
      if (taken !== undefined) this.ledger.mark("taken", undefined);
    }
    // The published changes leave the file beside the ledger with this.
    this.ledger.checkpoint();
    return tidied;
  }

  /**
   * Publishes everything committed before the call, and answers whether the copy has it. False
   * when the folder was replaced, and at the first failure: the publish is then tried again with
   * growing pauses, with no other call. With `thorough`, the copy has also let go of every file
   * that nothing names, unfinished uploads included: false when it could not tell which those are.
   */
  async reach(thorough = false): Promise<boolean> {
    if (this.replaced) return false;
    const doubt = Promise.withResolvers<boolean>();
    const told = () => doubt.resolve(false);
    this.doubts.add(told);
    // A call that is ended does not wait for the bucket.
    const ended = endSignal();
    if (ended?.aborted) told();
    ended?.addEventListener("abort", told, { once: true });
    this.reaching++;
    const landed = this.publish(thorough ? "tidied" : "deleted").then(
      (done) => {
        this.failure = undefined;
        return done;
      },
      (error) => {
        this.failed(error);
        return false;
      },
    );
    void landed.finally(() => this.reaching--);
    // A publish that is failing already is not waited for.
    if (this.copy?.failure !== undefined) told();
    try {
      return await Promise.race([landed, doubt.promise]);
    } finally {
      ended?.removeEventListener("abort", told);
      this.doubts.delete(told);
    }
  }

  /**
   * Where a save waits for the copy: whether a landed publish, of this program or another one of
   * the folder, is one that searches here do not show yet.
   */
  lags(): boolean {
    return this.shows !== undefined && this.ledger.marks().landed !== this.shown;
  }

  private show(copy: BucketCopy) {
    const { record } = copy;
    if (!record || !this.shows) return;
    const versions = versionsOf(record);
    const said = JSON.stringify([...versions]);
    if (this.takeOver && said !== this.said) {
      const file = join(this.dir, PUBLISHED);
      writeFileSync(`${file}.part`, said, { flush: true });
      renameSync(`${file}.part`, file);
      this.said = said;
    }
    this.shows(versions);
    this.shown = record.mark;
  }

  /**
   * Where a save waits for the copy: answers once the copy holds everything committed before the
   * call. While the bucket cannot be reached this waits, and the publish is tried again. Fails
   * with `store_locked` when another server has taken the copy over: nothing is then confirmed.
   * With `deleted`, it also waits for the deletes that follow. In `confirmedLater` it only notes
   * how far the caller there has to wait.
   */
  async confirmed(wait?: CopyWait, until: Confirmed = "landed"): Promise<void> {
    if (!this.savedInCopy) return;
    const put = later.getStore();
    if (put) {
      if (until === "deleted") put.until = until;
      return;
    }
    this.admit();
    this.reaching++;
    const sent = (async () => {
      try {
        await this.publish(until);
        this.failure = undefined;
      } catch (error) {
        this.failed(error);
        this.admit();
        throw error;
      } finally {
        this.reaching--;
      }
    })();
    // The publish goes on after the caller's time is up: its save is then in the copy later.
    await this.inTime(
      sent,
      () =>
        new GroveIndexError(
          "unavailable",
          "The index's copy in the bucket did not confirm the save in time. It may still be kept.",
          {
            hint: "Send it again, or run the command again: that is safe, and it is answered once the copy has it.",
          },
        ),
      wait,
    );
  }

  /** Answers with `work`, or fails when the save's time is up or its caller has gone. `work` goes on. */
  private async inTime(
    work: Promise<void>,
    late: () => GroveIndexError,
    wait: CopyWait = {},
  ): Promise<void> {
    wait.until ??= giveUpAt();
    const limit = AbortSignal.timeout(Math.max(0, Math.ceil(wait.until - performance.now())));
    const over = Promise.withResolvers<never>();
    const stop = () => over.reject(late());
    limit.addEventListener("abort", stop, { once: true });
    const ended = endSignal();
    if (ended?.aborted) stop();
    ended?.addEventListener("abort", stop, { once: true });
    work.catch(() => {});
    over.promise.catch(() => {});
    try {
      await staged("copy", () => Promise.race([work, over.promise]));
    } finally {
      limit.removeEventListener("abort", stop);
      ended?.removeEventListener("abort", stop);
    }
  }

  /**
   * Where a save waits for the copy: answers when the copy holds these parts, which a job is about
   * to name. They go beside publishes, so no other save waits for them. When the save's time is up
   * they are still sent, and the same save sent again goes on from there.
   */
  async ahead(parts: { key: string; from: string }[], wait?: CopyWait): Promise<void> {
    if (!this.savedInCopy || !parts.length) return;
    this.admit();
    const sent = (async () => {
      const copy = await this.connect();
      this.admit();
      await copy.ahead.send(parts);
    })();
    await this.inTime(
      sent,
      () =>
        new GroveIndexError(
          "unavailable",
          "The index's copy in the bucket did not take the document's media in time.",
          {
            hint: "Send it again: what the copy has is not sent twice.",
            details: { unconfirmed: true },
          },
        ),
      wait,
    );
  }

  /** Lets the copy go of parts sent ahead whose job never came. Not once the copy was lost. */
  forgetAhead() {
    if (this.replaced || !this.copy) return;
    if (this.copy.ahead.orphans()) this.soon();
  }

  private readonly closing = new AbortController();

  /**
   * After a table of the folder was found damaged: asks the next start to restore every file from
   * the copy, and answers once the bucket has the request. False when the copy cannot repair the
   * folder: it lacks a file itself, or another server writes it. While the bucket cannot be reached
   * this waits.
   */
  async askRepair(table: string): Promise<boolean> {
    const { signal } = this.closing;
    for (let pause = LOOK_MS; !signal.aborted; pause = Math.min(2 * pause, CONFIRM_MS)) {
      try {
        const copy = await this.connect();
        if (this.replaced || !(await copy.complete())) return false;
        // The bucket's request ends with the first server that is whole. This one is for the folder.
        await writeFile(join(this.dir, REPAIRING), "").catch(() => {});
        await askRepair(this.bucket, table, signal);
        return true;
      } catch (error) {
        if (error instanceof Replaced) this.failed(error);
        if (
          error instanceof GroveIndexError &&
          !["unavailable", "store_locked"].includes(error.code)
        )
          return false;
      }
      await sleep(pause, undefined, { signal, ref: false }).catch(() => {});
    }
    return false;
  }

  /** The folder was restored and found whole. */
  async repaired(): Promise<void> {
    await repairDone(this.bucket);
    await rm(join(this.dir, REPAIRING), { force: true });
  }

  /**
   * The folder was restored and is still damaged. Its next start downloads only what it lacks:
   * all of it again would be as damaged.
   */
  unrepaired(): Promise<void> {
    return writeFile(join(this.dir, REPAIRING), TRIED);
  }

  /** Whether a table of the folder is not the one that the copy holds, or a later version of it. */
  async strays(table: string): Promise<boolean> {
    return !this.replaced && (await this.connect()).strays(table);
  }

  /** Publishes after the answer. */
  soon() {
    void this.reach();
  }

  /**
   * Stops publishing, and ends the transfers that are running. Answers once no publish holds a
   * file of the folder.
   */
  async close(): Promise<void> {
    clearInterval(this.timer);
    clearInterval(this.signs);
    this.closing.abort();
    this.opened?.then((copy) => copy.close()).catch(() => {});
    const ended = Promise.all([this.copy?.close(), this.backups?.close()]);
    this.bucket.close();
    this.backupBucket?.close();
    await ended;
    // Why they failed was told already.
    await this.tidying?.catch(() => {});
    if (this.serving) rmSync(join(this.dir, PUBLISHED), { force: true });
    this.serving?.release();
  }
}

const later = new AsyncLocalStorage<{ until: Confirmed }>();

/**
 * Runs a write whose caller waits for the folder's copy itself, after it: with `FolderCopy.confirmed`,
 * once the write has left a queue that others wait in. Writes that end together then share one
 * change of the copy. `until` is how far that wait has to go.
 */
export async function confirmedLater<T>(
  write: () => Promise<T>,
): Promise<{ result: T; until: Confirmed }> {
  const put: { until: Confirmed } = { until: "landed" };
  const result = await later.run(put, write);
  return { result, until: put.until };
}

const noFolder = (dir: string, what: string) =>
  new GroveIndexError(
    "store_settings_invalid",
    `The folder ${dir} holds an index of its own, so it cannot ${what}.`,
    { hint: "Give an empty folder. Nothing in a folder that holds an index is replaced." },
  );

/**
 * Makes the empty folder `dir` the writer of the copy in the bucket, after its writer is lost: the
 * one command of an operator. The swap in the bucket comes first, so the writer before, if it still
 * runs, publishes nothing more; then the copy is downloaded. Fails when another server took the
 * copy over at the same moment.
 */
export async function adoptCopy(dir: string, settings: CopySettings): Promise<Applied> {
  // The folder is adopted once its ledger is restored. Until then this file says that
  // an adopt began, and the command starts again on such a folder.
  const began = join(dir, ADOPTING);
  const refuse = async () => {
    if (!existsSync(began) && (existsSync(join(dir, "ledger.db")) || (await ownTables(dir))))
      throw noFolder(dir, "take a copy over");
  };
  await refuse();
  const bucket = copyBucket(settings);
  let held: Held | undefined;
  try {
    await privateFolder(dir);
    held = await ownFolder(dir);
    await refuse();
    await writeFile(began, "");
    await syncFolders(dir, dir);
    const applied = await adopt(bucket, dir, { format: FOLDER_FORMAT_VERSION, owned: true });
    if (!applied) throw lostRace();
    await rm(began);
    return applied;
  } finally {
    held?.release();
    bucket.close();
  }
}

/**
 * Whether the index was found damaged and no server has read it whole since. The copy can be
 * damaged itself, so the one that writes it now is to read all of it before it is ready.
 */
export async function toRepair(dir: string, settings: CopySettings): Promise<boolean> {
  if ((await repairNoted(dir)) !== undefined) return true;
  const bucket = copyBucket(settings);
  try {
    return await repairAsked(bucket);
  } finally {
    bucket.close();
  }
}

/** Refuses a place for snapshots inside the copy's, or around it. */
function apart(copy: PlaceSettings, backup: PlaceSettings) {
  if (within(copy, backup))
    throw settingsInvalid(
      "Snapshots and the copy need a place of their own each, not one inside the other.",
      { copy: copy.uri, backup: backup.uri },
    );
}

/**
 * Makes the empty place that `copy` names the copy of a new index with the state of a snapshot,
 * by its id or `latest`, with no server. Every document of the snapshot is in it.
 */
export async function restoreCopy(id: string, copy: CopySettings, backup: BackupSettings) {
  apart(copy, backup);
  const to = copyBucket(copy);
  const from = copyBucket(backup, "place for snapshots");
  const passing = await mkdtemp(join(tmpdir(), "gidx-restore-"));
  try {
    return await restoreInto(id, { bucket: from, passing }, to);
  } finally {
    await rm(passing, { recursive: true, force: true });
    from.close();
    to.close();
  }
}

/** The marks that `current` has if the folder's index went back to a snapshot. */
const restoredMarks = async (dir: string): Promise<string[]> =>
  (await readFile(join(dir, RESTORED), "utf8").catch(() => "")).split("\n").filter(Boolean);

/**
 * Whether the server that had this folder set the index back to a snapshot before it ended: the
 * folder is then to be made what the copy holds. It did not where the copy has another mark, and
 * the folder goes on as it is.
 */
export async function wasRestored(dir: string, settings: CopySettings): Promise<boolean> {
  const marks = await restoredMarks(dir);
  if (!marks.length) return false;
  const bucket = copyBucket(settings);
  try {
    const now = await readCurrent(bucket);
    if (now && marks.includes(now.record.mark)) return true;
  } finally {
    bucket.close();
  }
  await rm(join(dir, RESTORED), { force: true });
  return false;
}

const lostRace = () =>
  new GroveIndexError("conflict", "Another server took the index's copy over at the same moment.");

/**
 * The start of a server whose saves are in the copy before they are answered. Where the bucket
 * holds a copy, the swap comes first, so a server that wrote it before publishes nothing more;
 * then the folder is made what the copy holds, and what it held beside that is discarded: none of
 * it was confirmed. Where the bucket holds no copy, the folder stays as it is and is published.
 * Answers whether the server before found the index damaged: every file is then downloaded again,
 * unless that was done already and did not help.
 */
export async function takeOver(dir: string, settings: CopySettings): Promise<boolean> {
  const bucket = copyBucket(settings);
  let held: Held | undefined;
  try {
    const now = await readCurrent(bucket);
    if (!now) {
      if (await holdsOlderIndex(bucket))
        throw new GroveIndexError(
          "index_format_unsupported",
          "The bucket holds an index in the format of an older version, which this version does not read.",
          {
            hint: "Build the index again: give an empty bucket or another prefix, and send the documents again.",
          },
        );
      await rm(join(dir, RESTORED), { force: true });
      return false;
    }
    if (takesOver(now.record)) throw otherSetting(true);
    await mkdir(dir, { recursive: true });
    // Before the swap: a server that runs on this folder would be refused its saves by it.
    held = await ownFolder(dir);
    const noted = await repairNoted(dir);
    const repair = noted !== undefined || (await repairAsked(bucket));
    const fresh = repair && noted !== TRIED;
    const ledger = existsSync(join(dir, "ledger.db"))
      ? new Ledger(dir, { owned: true })
      : undefined;
    try {
      await checkFolderIndex(dir, ledger, now.record.index);
    } finally {
      ledger?.close();
    }
    const format = FOLDER_FORMAT_VERSION;
    const note = join(dir, RESTORED);
    const mark = randomUUID();
    // A start that ends in the middle of this is known by its mark, and the next one does it again.
    if (existsSync(note)) await appendFile(note, `${mark}\n`, { flush: true });
    // Until the restore is complete, this file says that the folder's tables are the copy's.
    const began = join(dir, ADOPTING);
    const inPart = existsSync(began);
    await writeFile(began, "");
    await syncFolders(dir, dir);
    const applied = await adopt(bucket, dir, { format, fresh, owned: true, mark });
    // Without an answer another server won the swap, and this folder is as it was.
    if (applied || !inPart) await rm(began);
    if (!applied) throw lostRace();
    await rm(note, { force: true });
    return repair;
  } finally {
    held?.release();
    bucket.close();
  }
}

/**
 * A follower: a folder that holds the tables of a copy and only reads. It downloads what each new
 * record of the bucket names and switches when that is complete, so a server on the folder answers
 * searches a moment behind the writer. It never publishes. It takes the copy over when it is told,
 * and by itself where the servers of the index have that setting.
 */
export class Follower {
  private readonly bucket: ReturnType<typeof copyBucket>;
  private closed = new AbortController();
  private ended!: (error: unknown) => void;
  private reset!: () => void;
  private readonly leftovers = new Leftovers();
  /** Told when a file that the copy no longer names could not be deleted. */
  onUndeleted?: (error: unknown) => void;
  /** The record the folder holds. */
  applied!: Applied;
  private dir!: string;
  private running?: Promise<void>;
  private taken = false;
  private claiming = false;
  private readonly writing?: Writing;
  /** Whether a takeover by this server ends that the servers of the index take over by themselves. */
  private ends = false;
  private readonly silence = new Silence();
  /** Told when the writer has been silent for so long that this server takes the copy over. */
  private onSilence?: () => void;

  private constructor(bucket: ReturnType<typeof copyBucket>, writing?: Writing) {
    this.bucket = bucket;
    this.writing = writing;
  }

  /**
   * Makes the folder what the copy is now, then follows it. `reset` is told when a table of the
   * folder was replaced by a new one of its name, or is gone, as after the writer's reset: a
   * program that has the table open opens it again. `ended` is told when the copy can no longer
   * be followed. Where a server takes over by itself, `onSilence` is told each time the writer has
   * been silent for long enough.
   */
  static async start(
    dir: string,
    settings: CopySettings,
    ended: (error: unknown) => void,
    reset: () => void = () => {},
    onSilence?: () => void,
  ): Promise<Follower> {
    if (!(await dropUnused(dir))) throw noFolder(dir, "follow a copy");
    // It takes snapshots once it writes, so a wrong place for them is refused now.
    backupBucket(settings)?.close();
    const { takeOver } = settings;
    await dropNoted(dir);
    const follower = new Follower(copyBucket(settings), takeOver && { url: takeOver.url });
    follower.ends = settings.endsTakeOver === true;
    try {
      await privateFolder(dir);
      if (takeOver) await writeFile(join(dir, FOLLOWING), "");
      const format = FOLDER_FORMAT_VERSION;
      follower.applied = (await follow(follower.bucket, dir, { format }))!;
    } catch (error) {
      await follower.close();
      throw error;
    }
    follower.dir = dir;
    follower.unproven = (await repairNoted(dir)) !== undefined;
    follower.ended = ended;
    follower.reset = reset;
    follower.onSilence = onSilence;
    follower.follow();
    return follower;
  }

  private async run(dir: string) {
    const { signal } = this.closed;
    this.silence.broken();
    const pause = () => sleep(LOOK_MS, undefined, { signal, ref: false }).catch(() => {});
    for (await pause(); !signal.aborted; await pause()) {
      try {
        const format = FOLDER_FORMAT_VERSION;
        const sent = performance.now();
        const next = await follow(this.bucket, dir, { format, from: this.applied, closed: signal });
        const now = performance.now();
        if (next) {
          this.silence.broken();
          const on = takesOver(this.applied.record);
          this.applied = { record: next.record, etag: next.etag };
          // The setting was turned off. A server that has it is not one of this index's.
          if (this.writing && on && !takesOver(next.record)) throw otherSetting(false);
          if (next.reset) this.reset();
        } else if (this.silence.unchanged(sent, now) && takesOver(this.applied.record))
          this.onSilence?.();
        if (next?.unnamed) this.leftovers.seen(next.unnamed, now);
        const failed = await this.leftovers.drop(dir, now, KEEP_MS);
        if (failed !== undefined) this.onUndeleted?.(failed);
      } catch (error) {
        if (signal.aborted) return;
        this.silence.broken();
        // A bucket that cannot be reached is asked again.
        if (error instanceof GroveIndexError && error.code !== "unavailable")
          return this.ended(error);
      }
    }
  }

  /** Why the last try to take the copy over failed, while this server goes on following. */
  failure?: { code: string; message: string };

  /** Why a file that the copy no longer names is still in the folder after its time. */
  get undeleted(): unknown {
    return this.leftovers.undeleted;
  }

  /** Whether the servers of the index take it over by themselves. */
  get standsBy(): boolean {
    return this.writing !== undefined;
  }

  /** Whether the folder was downloaded again after damage and not all of it was read since. */
  unproven = false;

  /** The tables of the copy that the folder holds. */
  get tables(): Record<string, string> {
    return this.applied.record.tables;
  }

  /**
   * After a table of the folder was found damaged: has the next start download every file again.
   * False when that was done already and did not help, or when this server writes the index by now.
   */
  async askRepair(): Promise<boolean> {
    while (this.claiming && !this.taken) await sleep(LOOK_MS, undefined, { ref: false });
    if (this.taken || (await repairNoted(this.dir)) === TRIED) return false;
    await writeFile(join(this.dir, REPAIRING), "");
    return true;
  }

  /** The folder was downloaded again, and all of it was read. */
  repaired(): Promise<void> {
    return rm(join(this.dir, REPAIRING), { force: true });
  }

  /** The folder was downloaded again and is still damaged. */
  unrepaired(): Promise<void> {
    return writeFile(join(this.dir, REPAIRING), TRIED);
  }

  /** Where the server that writes the index can be reached, when it says so. */
  get writer(): string | undefined {
    return this.claiming ? undefined : this.applied.record.writer;
  }

  /** Makes the folder what the copy is now. Once `limit` ends, it is left with what it has. */
  private async catchUp(limit?: AbortSignal): Promise<void> {
    const format = FOLDER_FORMAT_VERSION;
    const { applied: from } = this;
    const next = await follow(this.bucket, this.dir, { format, from, closed: limit }).catch(
      (error) => {
        if (!limit?.aborted) throw error;
        return undefined;
      },
    );
    if (!next) return;
    this.applied = { record: next.record, etag: next.etag };
    // A takeover that fails goes on following, and the record can name again what was to go.
    if (next.unnamed) this.leftovers.seen(next.unnamed, performance.now());
    if (next.reset) this.reset();
  }

  /**
   * Makes the folder the writer of the copy it followed, ends the following, and says whether it
   * did. The swap comes first: from then on the writer before confirms nothing, so the folder
   * catches up to exactly the record that was swapped, however busy that writer was. So the new
   * writer never holds less than what was confirmed. The folder gets the copy's ledger last.
   *
   * It ends however busy the writer is: a try is two small requests, there are `CLAIMS` of them at
   * most, and what is downloaded after the swap is one record that nobody changes any more.
   *
   * With `silent`, because the writer has been silent, the swap goes out under the tag of the
   * record this folder holds, once. One that is refused shows that a writer is there.
   */
  async takeOver(silent = false): Promise<boolean> {
    if (this.taken) return true;
    this.claiming = true;
    this.closed.abort(new GroveIndexError("unavailable", "The follower was closed."));
    await this.running;
    const format = FOLDER_FORMAT_VERSION;
    const { bucket, dir, writing } = this;
    // In place while the folder is neither a second server's nor completely the writer's.
    const began = join(dir, ADOPTING);
    const ending = new AbortController();
    this.closed = ending;
    let own: Applied | undefined;
    let signs: ReturnType<typeof pulsing> | undefined;
    let held: Held | undefined;
    try {
      held = await ownFolder(dir);
      // What is here already need not be waited for once the writer before is refused.
      if (!silent) await this.catchUp(AbortSignal.timeout(CATCH_UP_MS));
      for (let tries = silent ? 1 : CLAIMS; !own && tries > 0; tries--) {
        const now = readable(await readCurrent(bucket), format);
        if (!writing && !this.ends && takesOver(now.record)) throw otherSetting(true);
        if (!silent || now.etag === this.applied.etag) own = await claim(bucket, now, writing);
      }
      if (!own && silent) {
        held.release();
        this.follow();
        return false;
      }
      if (!own)
        throw new GroveIndexError(
          "store_locked",
          `The writer changed the copy before each of ${CLAIMS} tries to take it over.`,
          { hint: "Nothing was changed. Try it again, or stop the writer first." },
        );
      if (writing) {
        signs = pulsing(bucket, own, ending.signal);
        await writeFile(began, "");
        await syncFolders(dir, dir);
      }
      await this.catchUp();
      if (!isDeepStrictEqual(this.applied.record.tables, own.record.tables)) throw new Replaced();
      const { mark } = own.record;
      await restoreOwned(bucket, dir, {
        format,
        mark: writing ? () => mark : mark,
        keep: true,
      });
      // At once: a search of this server opens the ledger from here on.
      held.release();
      if (signs) {
        own = await signs.stop();
        const ledger = new Ledger(dir);
        ledger.mark("landed", own.record.mark);
        ledger.close();
      }
      for (const name of [ADOPTING, FOLLOWING]) await rm(join(dir, name), { force: true });
      if (writing) await syncFolders(dir, dir);
    } catch (error) {
      held?.release();
      await signs?.stop().catch(() => {});
      const failed =
        error instanceof GroveIndexError
          ? error
          : new GroveIndexError("unavailable", "The copy could not be taken over.", {
              cause: error,
            });
      this.failure = shown(failed);
      // With the ledger in place the folder is no follower's any more: a new start sorts it out.
      if (existsSync(join(dir, "ledger.db"))) this.ended(failed);
      else {
        await rm(began, { force: true });
        // It follows again, and the next call goes on from here.
        this.follow();
      }
      throw failed;
    }
    this.failure = undefined;
    this.taken = true;
    this.bucket.close();
    return true;
  }

  private follow() {
    this.claiming = false;
    this.closed = new AbortController();
    this.running = this.run(this.dir);
  }

  /** Stops following. Answers once nothing is written to the folder any more. */
  async close(): Promise<void> {
    this.closed.abort(new GroveIndexError("unavailable", "The follower was closed."));
    this.bucket.close();
    await this.running;
  }
}
