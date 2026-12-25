/** A change of embedders: a second documents table is built beside the one that searches read. */
import type { PendingResult, Price } from "./sync.ts";

/** `start` and `back` build the other set's table and switch to it once it is whole, `switch` does with documents missing, `finish` drops the table that no longer counts. */
export const REINDEX_ACTIONS = ["start", "switch", "back", "finish"] as const;
export type ReindexAction = (typeof REINDEX_ACTIONS)[number];

type Space = { id: string; revision: string };

export interface ReindexStatus {
  /**
   * `none`: nothing was built. `building`: the job fills the new table. `paused`: by hand, or
   * `blocked` says why. `missing`: everything is there but the documents `missing` counts.
   * `switched`: searches read the new table, and the one before is kept for `back`.
   */
  state: "none" | "building" | "paused" | "missing" | "switched";
  /** The embedders searches use now. */
  from: Space[];
  /** The other set, as the server's settings name it. Absent when they name none. */
  to?: Space[];
  /** The job that builds. */
  job?: string;
  /** The documents of the index, and those the new table has as they are now. */
  documents: number;
  done: number;
  /** Documents that a sync has to send again, of which `ids` names the first 100. */
  missing?: { documents: number; ids: string[] };
  blocked?: { code: string; message: string };
}

/** What a build would do. Asking spends nothing. */
export interface ReindexPlan extends ReindexStatus {
  spaces: PendingResult["spaces"];
  price: Price;
  disk: { neededBytes: number; freeBytes: number };
}
