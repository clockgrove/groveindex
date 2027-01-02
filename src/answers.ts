/** The shape of each answer the server gives, for the OpenAPI document. */
import { z } from "zod";
import type { CollectionInfo } from "./collections.ts";
import type { Restored, Snapshot, Snapshots } from "./contract/backup.ts";
import type { IndexDescription } from "./contract/description.ts";
import type {
  HeldDocumentsResult,
  ListResult,
  PatchResult,
  PutWritten,
  StoredDocument,
} from "./contract/documents.ts";
import type { FindResult, OutliersResult } from "./contract/find.ts";
import type { IngestJobStatus, Queued } from "./contract/jobs.ts";
import type { ReindexPlan, ReindexStatus } from "./contract/reindex.ts";
import type { RemoveResult } from "./contract/removal.ts";
import type { IndexStatus } from "./contract/status.ts";
import type { HeldViewsResult, PendingResult, SyncQueued, SyncWritten } from "./contract/sync.ts";
import { type Capabilities, type ErrorBody, type Operation } from "./routes.ts";
import { signalOrder } from "./signals.ts";
import { anchor, viewKindSchema } from "./wire.ts";

// Distribute over union members so branch-specific keys (such as anchor.page) count.
type Keys<T> = T extends unknown ? keyof T : never;
type Value<T, K> = T extends unknown ? (K extends keyof T ? T[K] : never) : never;

// An open record preserves every key. For closed objects even optional fields
// need a schema entry, including inside arrays and nullable answers.
type Missing<T, Output> = T extends readonly (infer Item)[]
  ? Missing<Item, Value<Output, number>>
  : T extends object
    ? string extends Keys<Output>
      ? never
      : {
          [K in keyof T]-?: K extends Keys<Output> ? Missing<T[K], Value<Output, K>> : K;
        }[keyof T]
    : never;

function answer<T>() {
  return <S extends z.ZodType>(schema: S & Record<Missing<T, z.output<S>>, never>): S => schema;
}

const count = z.number().int().nonnegative();
const kind = viewKindSchema.describe(
  "A kind of media. A later server may send a new kind; accept it.",
);
const newShape = "A later server may send a new shape; accept it.";
const fields = z.record(
  z.string(),
  z.union([z.string(), z.number(), z.array(z.string()), z.boolean()]),
);
const metadata = z.record(z.string(), z.unknown());
const price = z.union([z.object({ usd: z.number() }), z.literal("unknown")]);
const builtFrom = z.object({ head: z.string(), at: z.string() }).nullable();
const revision = z.object({ id: z.string(), revision: z.string() });
const embedder = revision.extend({ dimension: count, paid: z.boolean() });
const code = z
  .string()
  .describe("Stable. A later server may send a code this version does not define; accept it.");
const problem = z.object({ code, message: z.string(), hint: z.string().optional() });
const itemErrors = z.array(z.object({ id: z.string(), error: problem }));

const snapshot: z.ZodType<Snapshot> = answer<Snapshot>()(
  z.object({
    id: z.string(),
    at: z.string().describe("When the state it holds was read."),
    until: z.string().describe("When it is deleted. The newest stays until there is another."),
    bytes: count,
    scheduled: z.boolean(),
  }),
);
const some = z.object({
  count,
  ids: z.array(z.object({ collection: z.string(), id: z.string() })).optional(),
});
const restored: z.ZodType<Restored> = answer<Restored>()(
  z.object({
    id: z.string().describe("The id of the restore."),
    snapshot: z.string(),
    at: z.string(),
    notInIt: some.describe(
      "The documents saved since the snapshot was taken, whose last save is not in the index, and the first 100 of them.",
    ),
    removedAgain: count.describe(
      "How many documents of the snapshot were taken out again, as they had been removed since.",
    ),
    cancelled: some.describe(
      "The saves that waited in the snapshot's ingest jobs and were not taken up again.",
    ),
  }),
);
export const SNAPSHOTS_ANSWER: z.ZodType<Snapshots> = answer<Snapshots>()(
  z.object({
    snapshots: z.array(snapshot).describe("The newest first."),
    making: z.string().optional().describe("The one that is being taken."),
    restoring: z.string().optional().describe("The id of the restore that is being made."),
    error: problem.optional().describe("Why the last try to take, delete or restore one failed."),
  }),
);
export const SNAPSHOT_ANSWER = z.object({ id: z.string() });
export const RESTORE_ANSWER = z.object({
  id: z.string().describe("The id of the restore, for `copy.restored` of the status."),
  snapshot: z.string(),
});

const indexFreshness = z.object({
  collection: z.string(),
  backend: z.string(),
  fresh: z.boolean(),
  builtFrom,
  fromSource: z
    .boolean()
    .optional()
    .describe("True when no build finished but the index holds documents a source wrote."),
  spaces: z
    .array(revision)
    .optional()
    .describe("The spaces searched, for a credential that may not describe the collection."),
});
const hit = z.object({
  collection: z.string(),
  id: z.string(),
  uri: z.string(),
  rank: z.number().int().positive(),
  score: z.number(),
  view: z.string(),
  media: kind.describe("The kind of the view that matched best."),
  anchor: anchor.optional().describe(`Where in the document that view lies. ${newShape}`),
  fields,
  text: z.string().optional().describe("The matched passage."),
  passages: z
    .array(
      z.object({
        view: z.string(),
        media: kind,
        anchor: anchor.optional().describe(`Where in the document the passage lies. ${newShape}`),
        text: z.string().optional(),
        score: z.number(),
      }),
    )
    .optional()
    .describe("The document's matching passages: the hit's own first, then best first."),
  context: z
    .array(z.object({ text: z.string(), offset: count.describe("Where it starts in the text.") }))
    .optional()
    .describe("The text around the document's best passages, in reading order."),
  documentText: z.string().optional(),
  provenance: z.object({
    origin: z.string(),
    via: z.string().optional(),
    sourceUri: z.string().optional(),
    retrievedAt: z.string().optional(),
    pushedAt: z.string().optional(),
    client: z.object({ name: z.string(), version: z.string() }).optional(),
    sourcePath: z.string().optional(),
    sha256: z.string().optional(),
    size: z.number().optional(),
    mediaType: z.string().optional(),
    converter: revision.optional(),
  }),
  metadata: metadata.optional(),
  signals: z.array(
    z.object({
      signal: z
        .enum(signalOrder)
        .describe("Which signal. A later server may send a new one; accept it."),
      space: z.string().optional(),
      example: count.optional(),
      rank: z.number().int().positive(),
      score: z.number(),
    }),
  ),
});
const find: z.ZodType<FindResult> = answer<FindResult>()(
  z.object({
    hits: z.array(hit),
    nextCursor: z.string().optional(),
    pendingVectors: count.optional(),
    reranked: z.object({ by: z.string(), error: z.string().optional() }).optional(),
    spacesLeftOut: z
      .array(
        z.object({
          space: z.string(),
          input: z.enum(["words", "example"]),
          reason: z.enum(["query", "setting", "not_asked", "read_only"]),
        }),
      )
      .optional(),
    fresh: z.boolean(),
    indexes: z.array(indexFreshness),
    merge: z
      .object({ limit: count, total: count.optional() })
      .optional()
      .describe("Paging information for merging results."),
  }),
);

const stored = z.object({
  id: z.string(),
  uri: z.string(),
  fields,
  metadata: metadata.optional(),
  text: z
    .object({
      content: z.string(),
      offset: count.describe("Where `content` starts in the whole text."),
      length: count.describe("The whole text's length in characters."),
      nextOffset: count.optional().describe("Where to go on, when there is more."),
    })
    .optional(),
});
const embedded = { embeddedImages: count, embeddedTexts: count, embeddedAudio: count };
const transcribedS = z.number().nonnegative();
const work = { images: count, texts: count, audio: count, video: count };
const spacesWork = z.array(
  z.object({
    space: z.string(),
    ...work,
    units: metadata.optional(),
    price: price.optional(),
  }),
);

const reindex = z.object({
  state: z
    .enum(["none", "building", "paused", "missing", "switched"])
    .describe("Where the change is. A later server may send a new state; accept it."),
  from: z.array(revision).describe("The embedders that searches use now."),
  to: z.array(revision).optional().describe("The other set, when the server's settings name one."),
  job: z.string().optional().describe("The job that builds."),
  documents: count.describe("The documents of the index."),
  done: count.describe("Those the new table has as they are now."),
  missing: z
    .object({ documents: count, ids: z.array(z.string()) })
    .optional()
    .describe("The documents a sync has to send again. `ids` holds the first 100."),
  blocked: problem.omit({ hint: true }).optional().describe("Why it does not go on right now."),
});

const unread = z
  .array(
    z.object({
      id: z.string(),
      code: z.string(),
      message: z.string(),
      again: z.literal(true).optional(),
    }),
  )
  .optional()
  .describe(
    "Documents whose content, or part of it, could not be read. Their names, fields and what was read are indexed.",
  );

const job: z.ZodType<IngestJobStatus> = answer<IngestJobStatus>()(
  z.object({
    job: z.string(),
    collection: z.string(),
    outcome: z
      .enum(["running", "paused", "cancelled", "committed", "failed"])
      .describe("The one closed set: a later server within v1 sends no other outcome."),
    total: count,
    embedded: count.describe("Processed, and waiting to be published."),
    wordsOnly: count.optional().describe("Searchable by words while vectors are due."),
    committed: count.describe("Published, removals included."),
    removed: count,
    failed: count,
    superseded: count.describe("Replaced by a later write before they were committed."),
    cancelled: count,
    price: price.optional(),
    ...embedded,
    embeddedVideo: count,
    transcribedS,
    secretsRemoved: count.optional(),
    unread,
    errors: itemErrors,
    blocked: problem.optional().describe("Why no document can be processed right now."),
  }),
);

const queued = answer<Queued>()(z.object({ job: z.string().describe("The job to wait for.") }));
const missing = z
  .array(z.string())
  .optional()
  .describe("Parts that documents in `needed` name and the server does not hold: send them again.");
const syncQueued = answer<SyncQueued>()(
  queued.extend({
    needed: z
      .array(z.string())
      .min(1)
      .optional()
      .describe("The ids whose content to send; absent when the sync wants none."),
    missing,
    errors: itemErrors.optional(),
    unread,
  }),
);
const putWritten = answer<PutWritten>()(
  z.object({
    writtenIds: z.array(z.string()),
    unchangedIds: z.array(z.string()),
    ...embedded,
    transcribedS,
    secretsRemoved: count.optional(),
    unread,
  }),
);
const syncWritten = answer<SyncWritten>()(
  z.object({
    needed: z.array(z.string()).describe("The ids whose content to send."),
    missing,
    leftOut: z
      .array(
        z.discriminatedUnion("reason", [
          z.object({ path: z.string(), reason: z.literal("lfs_pointer") }),
          z.object({
            id: z.string(),
            field: z.string().optional(),
            reason: z.enum(["invalid_json", "invalid_value", "invalid_field", "reserved_field"]),
          }),
        ]),
      )
      .optional(),
    unread,
    failed: count.optional().describe("How many documents a job could not index."),
    errors: itemErrors.optional().describe("The documents a job could not index."),
    written: count,
    removed: count,
    ...embedded,
    embeddedVideo: count,
    transcribedS,
    secretsRemoved: count.optional(),
  }),
);

/** The answer a queued put or sync gives, with status 202. */
export const QUEUED_ANSWERS = { put: queued, sync: syncQueued };
/** The answer a put or sync gives when it wrote, with status 200. */
export const WRITTEN_ANSWERS = { put: putWritten, sync: syncWritten };

export const ANSWERS = {
  warm: z.object({}),
  describe: answer<IndexDescription>()(
    z.object({
      embedWords: z.boolean().optional(),
      backend: z.string(),
      removeSecrets: z.boolean().optional(),
      acceptsSecretCounts: z.boolean().optional(),
      collection: z.string(),
      embedder,
      spaces: z.array(
        z.object({
          ...embedder.shape,
          inputs: z
            .array(z.enum(["image", "text", "audio", "video"]))
            .describe("The media the space reads. A later server may add a kind; accept it."),
          localQueries: z
            .literal(true)
            .optional()
            .describe("The hosted space embeds queries with a local copy of its model."),
          hosted: metadata.optional().describe("A hosted space's route, model and prices."),
        }),
      ),
      media: z
        .array(z.enum(["image", "audio", "video", "text"]))
        .describe("The media the collection holds. A later server may add a kind; accept it."),
      transcriber: revision
        .extend({
          paid: z.literal(true).optional(),
          leavesMachine: z.literal(true).optional(),
          language: z.string().optional(),
        })
        .optional(),
      fields: z
        .record(z.string(), z.enum(["string", "number", "strings", "version"]))
        .describe("Each field's type. A later server may add a type; accept it."),
      convertWith: z.array(z.string()).optional(),
      partLimit: count
        .optional()
        .describe("From a server that takes media in parts: the most bytes one part may have."),
    }),
  ),
  status: answer<IndexStatus>()(
    z.object({
      shared: z.object({ pid: count }).optional(),
      collection: z.string(),
      backend: z.string(),
      removeSecrets: z.boolean().optional(),
      embedder,
      recordedEmbedder: revision.extend({ dimension: count }).nullable(),
      pendingVectors: count.optional(),
      documents: count,
      removal: z
        .object({
          complete: z.boolean().describe("Whether the index and its copy are free of them."),
          rebuild: z
            .array(z.string())
            .optional()
            .describe("Collections to rebuild to finish the removal."),
          since: z.string().optional(),
          backups: z
            .array(z.object({ id: z.string(), at: z.string(), until: z.string().optional() }))
            .optional()
            .describe(
              "The snapshots that can still hold removed documents, until each is deleted.",
            ),
          backupsUnread: z
            .literal(true)
            .optional()
            .describe("The place of the snapshots could not be read, so any may hold some."),
          error: problem
            .optional()
            .describe("Why a file that can hold some could not be deleted from the server's disk."),
        })
        .optional(),
      backup: z
        .object({
          last: snapshot.optional(),
          next: z.string().optional().describe("When the server takes the next one."),
          making: z.string().optional().describe("The one that is being taken."),
          restoring: z.string().optional().describe("The id of the restore that is being made."),
          error: problem
            .optional()
            .describe("Why the last try to take, delete or restore one failed."),
        })
        .optional()
        .describe("The index's snapshots, on a server that takes them."),
      copy: z
        .object({
          writer: z.boolean().describe("Whether this server writes the copy."),
          lacking: count.describe("The saves made here that the copy does not have yet."),
          publishing: z.boolean().describe("Whether the server is sending to the bucket now."),
          error: problem.optional().describe("Why publishing fails right now."),
          restored: restored
            .optional()
            .describe("The last time the index went back to a snapshot."),
        })
        .optional()
        .describe("The index's copy in a bucket, when it keeps one."),
      newerWork: z
        .object({ documents: count, formats: z.array(count) })
        .optional()
        .describe(
          "Waiting documents that a later version queued in a format this server does not read. They stay waiting for a version that does.",
        ),
      damaged: z
        .object({
          table: z.string(),
          hint: z.string(),
        })
        .optional()
        .describe("The table with a missing or unreadable file and how to repair it."),
      disk: z.object({ freeBytes: z.number(), low: z.boolean() }).optional(),
      reindex: reindex.optional().describe("A change of embedders, once one was started."),
      builtFrom,
      fresh: z.boolean(),
      heardOtherwise: z
        .object({ documents: count, pushed: count, pushedIds: z.array(z.string()) })
        .optional()
        .describe(
          "Recordings whose words came from another speech model or language than the index uses now. A sync reads the source's again; put the pushed ones again.",
        ),
      format: metadata.optional(),
      localEndpoint: metadata.optional(),
      server: z
        .object({
          image: z.enum(["full", "slim", "text"]).optional(),
          localModels: z.array(z.string()).optional(),
          restarts: count.optional(),
          region: z.string().optional(),
          location: z.string().optional(),
          wantedRegion: z
            .string()
            .optional()
            .describe("The region it was asked to run in, only when it runs in another."),
          failedUpdate: z
            .string()
            .optional()
            .describe(
              "When an update failed: its server was not ready in time, and this older one goes on.",
            ),
        })
        .optional(),
      decoders: z.array(metadata).optional(),
      baseline: metadata.optional(),
      cuda: z.boolean().optional(),
      cudaMedia: z.boolean().optional(),
      reranker: z.object({ name: z.string(), reason: z.string().optional() }).optional(),
      providers: metadata.optional(),
      hidden: z.object({ files: count, folders: count }).optional(),
      conversion: metadata.optional(),
      captureServices: z.array(metadata).optional(),
      retention: z
        .array(
          z.object({
            kind: z
              .enum(["embedder", "converter"])
              .describe("What is retained. A later server may add a kind; accept it."),
            id: z.string(),
            retention: z.string(),
          }),
        )
        .optional(),
      drift: z.array(z.object({ space: z.string(), cosine: z.number().nullable() })).optional(),
    }),
  ),
  sync: z.union([syncWritten, syncQueued]),
  pending: answer<PendingResult>()(
    z.object({
      needed: z.array(z.string()),
      ...work,
      spaces: spacesWork,
      price,
      audioWindows: count,
      needsTranscriber: z.boolean(),
      transcribeS: z.number().nonnegative(),
      fingerprint: z.string(),
      conversion: z
        .object({
          files: count,
          pages: count,
          hosted: z.array(z.object({ converter: z.string(), files: count, pages: count, price })),
          ids: z.array(z.string()),
        })
        .optional(),
      capture: z
        .object({ service: z.string(), pages: count, price, ids: z.array(z.string()) })
        .optional(),
    }),
  ),
  "held-views": answer<HeldViewsResult>()(z.object({ views: z.array(z.string()) })),
  "held-documents": answer<HeldDocumentsResult>()(
    z.object({
      ids: z.array(z.string()).describe("Those in the index now."),
      queued: z.array(z.string()).describe("Those that are not, and wait to be indexed."),
    }),
  ),
  find,
  "example-vector": z.object({ vector: z.array(z.number()).nullable() }),
  outliers: answer<OutliersResult>()(
    z.object({
      members: count,
      ranking: z.array(z.object({ id: z.string(), distance: z.number() })),
    }),
  ),
  get: answer<StoredDocument | null>()(stored.nullable()),
  list: answer<ListResult>()(
    z.object({
      documents: z.array(stored),
      nextOffset: count.optional(),
    }),
  ),
  put: z.union([putWritten, queued]),
  patch: answer<PatchResult>()(z.object({ patched: count, queued: count })),
  remove: answer<RemoveResult>()(
    z.object({
      removed: count,
      queued: count,
      at: z.string(),
      job: z
        .string()
        .optional()
        .describe(
          "Set, with HTTP 202, when the index's copy in a bucket does not have the removal yet. The job is done once it has.",
        ),
    }),
  ),
} satisfies Record<Exclude<Operation, "media">, z.ZodType>;

export const JOB_ANSWER = job;
export const REINDEX_ANSWER: z.ZodType<ReindexStatus> = answer<ReindexStatus>()(reindex);
export const REINDEX_PLAN_ANSWER = answer<ReindexPlan>()(
  reindex.extend({
    spaces: spacesWork.describe("What each embedder still has to embed. Empty while a job builds."),
    price,
    disk: z.object({ neededBytes: count, freeBytes: count }),
  }),
);
export const CAPABILITIES_ANSWER: z.ZodType<Capabilities> = answer<Capabilities>()(
  z.object({
    version: z.string().describe("The server's GroveIndex version."),
    resolvesHashes: z.boolean().describe("Whether it reads media sent by hash from a blob source."),
  }),
);
export const COLLECTIONS_ANSWER = z.object({
  collections: answer<CollectionInfo[]>()(
    z.array(
      z.object({
        name: z.string(),
        spaces: z.array(
          revision.extend({
            dimension: count,
            retention: z.string().optional(),
            localEndpoint: z
              .object({ host: z.string(), model: z.string(), local: z.boolean() })
              .optional(),
          }),
        ),
        documents: count,
        builtFrom,
      }),
    ),
  ),
});
export const ERROR_ANSWER = answer<ErrorBody>()(
  z.object({
    error: problem.extend({ details: metadata }),
  }),
);
