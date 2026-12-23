import { AsyncLocalStorage } from "node:async_hooks";
import type { Connection } from "@lancedb/lancedb";
import {
  CheckpointTooLarge,
  CommitJournal,
  type CommitLayout,
  type CommitStep,
  savedInPart,
} from "./commit-intent.ts";
import { GroveIndexError } from "./errors.ts";
import type { IndexFormat } from "./index-format.ts";
import { S3Lease } from "./lease.ts";

type Owner = { lease: S3Lease; journal: CommitJournal };
type Batch = { steps: CommitStep[]; open: boolean };

/** Only calls descended from work can append to its intent. Other callers queue. */
export class LanceCommit {
  private readonly layout: CommitLayout;
  private readonly context = new AsyncLocalStorage<Batch>();
  private tail = Promise.resolve();
  private owner?: Owner;
  private closed = false;
  /** The turn of the writer that holds the slot, and whether it has saved a batch. */
  private turn?: { saved: boolean };
  private readonly create: () => Promise<Owner>;

  constructor(
    uri: string,
    options: Record<string, string>,
    connection: () => Promise<Connection>,
    apply: ConstructorParameters<typeof CommitJournal>[4],
    readFormat: () => Promise<IndexFormat | undefined>,
    layout: CommitLayout,
    restored: (name: string) => void,
    apart: (name: string) => boolean,
  ) {
    this.layout = layout;
    this.create = async () => {
      if (this.closed) throw new Error("Closed Lance store");
      const db = await connection();
      if (this.closed) throw new Error("Closed Lance store");
      const lease = new S3Lease(uri, options);
      return {
        lease,
        journal: new CommitJournal(uri, options, lease, db, apply, readFormat, restored, apart),
      };
    };
  }

  begin() {
    this.turn = { saved: false };
  }

  end() {
    this.turn = undefined;
  }

  private enqueue<T>(work: () => Promise<T>): Promise<T> {
    const done = this.tail.then(work);
    this.tail = done.then(
      () => {},
      () => {},
    );
    return done;
  }

  /** How many batches changed data. */
  commits = 0;

  batch(work: (steps: CommitStep[]) => Promise<void>): Promise<void> {
    const current = this.context.getStore();
    if (current?.open) return work(current.steps);
    return this.enqueue(async () => {
      this.owner ??= await this.create();
      const { journal } = this.owner;
      const batch: Batch = { steps: [], open: true };
      const commit = async (steps: CommitStep[]) => {
        try {
          if (steps.length) {
            await journal.commit(steps, "held", this.layout);
            if (this.turn) this.turn.saved = true;
          } else await journal.recover();
        } catch (error) {
          if (!(error instanceof CheckpointTooLarge)) this.owner = undefined;
          if (this.turn?.saved && error instanceof GroveIndexError && error.code === "store_locked")
            throw savedInPart("Send it again to finish it.", error);
          throw error;
        }
      };
      // Repair interrupted work before staging decisions based on table presence or indexes.
      await commit([]);
      try {
        await this.context.run(batch, () => work(batch.steps));
      } finally {
        batch.open = false;
      }
      if (batch.steps.length) await commit(batch.steps);
      if (batch.steps.some((s) => s.kind !== "upkeep")) this.commits++;
    });
  }

  /** Runs one errand with the journal while no batch is open. */
  errand<T>(run: (journal: CommitJournal) => Promise<T>): Promise<T> {
    return this.enqueue(async () => {
      this.owner ??= await this.create();
      const { journal } = this.owner;
      try {
        // Also takes the lease again when it ran out since the last write.
        await journal.recover();
        return await run(journal);
      } catch (error) {
        journal.destroy();
        this.owner = undefined;
        throw error;
      }
    });
  }

  async stagingRead<T>(read: () => Promise<T>) {
    if (!this.context.getStore()?.open) return read();
    const owner = this.owner!;
    try {
      return await owner.journal.stagingRead(read);
    } catch (error) {
      owner.journal.destroy();
      this.owner = undefined;
      throw error;
    }
  }

  release() {
    return this.enqueue(async () => {
      try {
        await this.owner?.lease.release();
      } finally {
        this.owner?.journal.destroy();
        this.owner = undefined;
      }
    });
  }

  get heldSince() {
    return this.owner?.lease.heldSince;
  }

  get holder() {
    return this.owner?.lease.holder;
  }

  close() {
    this.closed = true;
    this.owner?.journal.destroy();
    this.owner = undefined;
  }
}
