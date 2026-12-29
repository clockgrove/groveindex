/** A change of embedders: a second documents table is built beside the one that searches read. */
import type { PendingResult, Price } from "./sync.ts";

/** `start` and `back` build the other set's table and switch to it once it is whole, `switch` does with documents missing, `finish` drops the table that no longer counts. */
export type ReindexAction = "start" | "switch" | "back" | "finish";

export interface ReindexStatus {
  /**
   * `none`: nothing was built. `building`: the job fills the new table. `paused`: by hand,
   * as a restored snapshot had it under way, or `blocked` says why. `missing`: everything is there but the documents `missing` counts.
   * `switched`: searches read the new table, and the one before is kept for `back`.
   */
  state: "none" | "building" | "paused" | "missing" | "switched";
  /** The embedders searches use now. */
  from: { id: string; revision: string }[];
  /** The other set, as the server's settings name it. Absent when they name none. */
  to?: { id: string; revision: string }[];
  /** The job that builds. */
  job?: string;
  /** The documents of the index, and those the new table has as they are now. */
  documents: number;
  done: number;
  /** Documents that a sync has to send again, of which `ids` names the first 100. */
  missing?: { documents: number; ids: string[] };
  /** Folder edits remain after the switch. */
  syncPending?: boolean;
  blocked?: { code: string; message: string };
}

/**
 * What a build would do. Asking spends nothing, and reads each document that the other table
 * lacks. While a job builds, only how it stands is told: `spaces` is empty and `price` `unknown`.
 */
export interface ReindexPlan extends ReindexStatus {
  spaces: PendingResult["spaces"];
  price: Price;
  disk: { neededBytes: number; freeBytes: number };
}
