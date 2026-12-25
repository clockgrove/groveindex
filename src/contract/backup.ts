/** A kept state of an index, with every file it needs, in a bucket place of its own. */
export interface Snapshot {
  id: string;
  /** When the state it holds was read. What was answered before it was asked for is in it. */
  at: string;
  /** When it is deleted. The newest one stays longer, until there is another. */
  until: string;
  /** The bytes of its files. Snapshots share the files that did not change between them. */
  bytes: number;
  /** Whether the server took it by itself. */
  scheduled: boolean;
}

/** What a server tells of its snapshots, the newest first. */
export interface Snapshots {
  snapshots: Snapshot[];
  /** The id of the one that is being taken. */
  making?: string;
  /** Why the last try to take or delete one failed. */
  error?: { code: string; message: string };
}

/** A snapshot that can still hold removed documents. */
export interface SnapshotRef {
  id: string;
  at: string;
  /** When it is deleted. Absent while it is being taken. */
  until?: string;
}

/** The state of an index's snapshots, on the server that takes them. */
export interface BackupStatus {
  /** The newest one. */
  last?: Snapshot;
  /** When the server takes the next one by itself. */
  next?: string;
  /** The id of the one that is being taken. */
  making?: string;
  /** Why the last try to take or delete one failed. It is tried again. */
  error?: { code: string; message: string };
}
