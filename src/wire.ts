/** The HTTP wire of the index contract: operation names, request schemas, and how errors cross. */
import type { CanonicalDocument } from "@clockgrove/groveconvert";
import { z } from "zod";
import type {
  Example,
  FindQuery,
  GetRequest,
  ListRequest,
  HeldViewsRequest,
  IngestJobAction,
  PutDocument,
  PutOptions,
  RankRequest,
  StatusOptions,
  SyncRequest,
} from "./contract.ts";
import type { GroveIndexErrorCode } from "./errors.ts";
import type { FilterTerm } from "./store.ts";

export const OPERATIONS = [
  "warm",
  "describe",
  "status",
  "sync",
  "pending",
  "held-views",
  "find",
  "example-vector",
  "rank",
  "get",
  "list",
  "media",
  "put",
  "patch",
  "remove",
] as const;
export type Operation = (typeof OPERATIONS)[number];

export const isOperation = (s: string): s is Operation =>
  (OPERATIONS as readonly string[]).includes(s);

export const DEFAULT_KEY_VARIABLE = "GROVEINDEX_API_KEY";

export const CAPABILITIES_PATH = "/v1/capabilities";

/** GET; answers `{ collections: CollectionInfo[] }`, the collections of every served store, sorted by name. */
export const COLLECTIONS_PATH = "/v1/collections";

/** What a server can do beyond the contract's operations. */
export interface Capabilities {
  /** True when the server reads a view sent as `sha256` and `mediaType` alone from its blob source. */
  resolvesHashes: boolean;
}

export const JOB_ACTIONS = ["pause", "resume", "cancel"] as const;

/** GET for a job's status; POST with an action after it to control the job. */
export const jobPath = (collection: string, id: string, action?: IngestJobAction): string =>
  `/v1/indexes/${encodeURIComponent(collection)}/jobs/${encodeURIComponent(id)}${action ? `/${action}` : ""}`;

export const operationPath = (collection: string, op: Operation): string =>
  `/v1/indexes/${encodeURIComponent(collection)}/${op}`;

const vector = z.array(z.number());
const fieldValue = z.union([z.string(), z.number(), z.array(z.string())]);
const scalar = z.union([z.string(), z.number(), z.boolean()]);

const vectorsBySpace = z.record(z.string(), vector);

/** An anchor: where a passage lies in its document. */
export const anchor = z.union([
  z.object({ startS: z.number(), endS: z.number() }),
  z.object({
    page: z.number(),
    bbox: z.tuple([z.number(), z.number(), z.number(), z.number()]).optional(),
  }),
  z.object({ section: z.array(z.string()) }),
  z.object({ sheet: z.string(), range: z.string() }),
  z.object({ slide: z.number() }),
  z.object({ fragment: z.string() }),
]);

const syncDocument = z.object({
  id: z.string(),
  uri: z.string(),
  version: z.string(),
  text: z.string().optional(),
  fields: z.record(z.string(), fieldValue).optional(),
  sidecar: z.record(z.string(), fieldValue.or(z.boolean())).optional(),
  provenance: z
    .object({
      sourcePath: z.string().optional(),
      sha256: z.string().optional(),
      size: z.number().optional(),
      mediaType: z.string().optional(),
      converter: z.object({ id: z.string(), revision: z.string() }).optional(),
    })
    .optional(),
  content: z
    .object({
      sha256: z.string(),
      views: z.array(
        z.object({
          view: z.string(),
          kind: z.enum(["image", "audio", "video", "transcript", "text"]).optional(),
          anchor: anchor.optional(),
          sha256: z.string(),
          mediaType: z.string().optional(),
          pixels: z.number().int().nonnegative().optional(),
          seconds: z.number().nonnegative().optional(),
          image: z.string().optional(),
          audio: z.string().optional(),
          video: z.string().optional(),
          text: z.string().optional(),
          vectors: vectorsBySpace.optional(),
        }),
      ),
      textVectors: vectorsBySpace.optional(),
    })
    .optional(),
});

const syncRequest = z.object({
  documents: z.array(syncDocument),
  head: z.string().optional(),
  rebuild: z.boolean().optional(),
  vectorsBy: z.array(z.object({ id: z.string(), revision: z.string() })).optional(),
  origin: z.string().optional(),
  transcriber: z.string().optional(),
});

const hash = z.string().regex(/^[a-f0-9]{64}$/);
const example = z.union([
  z.object({ sha256: hash }),
  z.object({ id: z.string() }),
  z.object({ uri: z.string() }),
  z.object({ image: z.string() }),
  z.object({ audio: z.string() }),
  z.object({ vector, space: z.string().optional() }),
]);

const filterField = z.object({ field: z.string(), access: z.boolean().optional() });
export const filterTerm = z.union([
  filterField.extend({
    op: z.enum(["=", "!=", "<", ">", "<=", ">=", "has"]),
    value: scalar,
  }),
  filterField.extend({ op: z.literal("in"), value: z.array(scalar) }),
]);

const findQuery = z.object({
  merge: z
    .object({
      limit: z.number().int().positive().optional(),
      examples: z.array(z.number().int().nonnegative()),
    })
    .optional(),
  words: z.string().optional(),
  like: z.union([example, z.array(example)]).optional(),
  where: z.union([z.string(), z.array(z.string())]).optional(),
  filter: z.array(filterTerm).optional(),
  limit: z.number().int().positive().optional(),
  collections: z.array(z.string().min(1)).min(1).optional(),
  mode: z.enum(["hybrid", "keyword", "vector"]).optional(),
  minScore: z.number().optional(),
  include: z.array(z.literal("documentText")).optional(),
  cursor: z.string().min(1).optional(),
  embedQuery: z.boolean().optional(),
});

const budget = { deadlineMs: z.number().int().nonnegative().optional() };
type Budget = { deadlineMs?: number };
const statusOptions = z.object({ checkDrift: z.boolean().optional() });
const heldViews = z.object({
  views: z.array(z.string()),
  kind: z.enum(["image", "audio", "video"]).optional(),
});
const exampleVector = z.object({
  example,
  filter: z.array(filterTerm).optional(),
  space: z.string().optional(),
  embedQuery: z.boolean().optional(),
});
const read = findQuery.pick({ where: true, filter: true }).extend(budget);
const rank = z.object({ ids: z.array(z.string()), filter: z.array(filterTerm).optional() });

/** A document put over the wire: the server reads no path, so it has no `file`. */
export const putDocument = z
  .object({
    id: z.string(),
    markdown: z.string().optional(),
    bytes: z.string().optional(),
    mediaType: z.string().optional(),
    uri: z.string().optional(),
    fields: z.record(z.string(), fieldValue).optional(),
    metadata: z.record(z.string(), z.unknown()).optional(),
    document: z.record(z.string(), z.unknown()).optional() as unknown as z.ZodOptional<
      z.ZodType<CanonicalDocument>
    >,
    assetBytes: z.record(z.string(), z.string()).optional(),
    screenshot: z.string().optional(),
    collection: z.string().optional(),
    via: z.string().optional(),
    sourceUri: z.string().optional(),
    retrievedAt: z.string().optional(),
  })
  .strict();
const hashDocument = putDocument
  .omit({ markdown: true, bytes: true, document: true, assetBytes: true, screenshot: true })
  .extend({
    view: z.literal("").optional(),
    sha256: z.string().regex(/^[a-f0-9]{64}$/),
    mediaType: z.string(),
  });
const urlDocument = hashDocument
  .omit({ view: true, sha256: true })
  .extend({ url: z.url({ protocol: /^https$/ }) });
const httpDocument = z.union([putDocument, hashDocument, urlDocument]);
type HttpDocument = PutDocument | z.infer<typeof hashDocument> | z.infer<typeof urlDocument>;
const put = z.object({
  documents: z.union([httpDocument, z.array(httpDocument)]),
  client: z.object({ name: z.string(), version: z.string() }).optional(),
  transcriber: z.string().optional(),
  job: z.boolean().optional(),
  requestId: z.string().optional(),
});
const byIds = z.strictObject({ ids: z.union([z.string(), z.array(z.string())]) });
const byFilter = z.strictObject({ filter: z.array(filterTerm).min(1) });
const update = {
  fields: z.record(z.string(), fieldValue).refine((fields) => Object.keys(fields).length > 0),
};
const patch = z.union([byIds.extend(update), byFilter.extend(update)]);
const remove = z.union([byIds, byFilter]);

export interface RequestBodies {
  warm: Budget;
  describe: Budget;
  status: StatusOptions;
  sync: SyncRequest;
  pending: SyncRequest & Budget;
  "held-views": HeldViewsRequest;
  find: FindQuery;
  "example-vector": Budget & {
    example: Example;
    space?: string;
    embedQuery?: boolean;
    filter?: FilterTerm[];
  };
  rank: RankRequest;
  get: GetRequest;
  list: ListRequest;
  media: Budget & { sha256: string; filter?: FilterTerm[] };
  put: {
    documents: HttpDocument | HttpDocument[];
    /** Index them in a job, whatever their number. */
    job?: boolean;
    /** Distinguishes a deliberate second job from a resend. */
    requestId?: string;
  } & PutOptions;
  patch: z.infer<typeof patch>;
  remove: z.infer<typeof remove>;
}

export const REQUEST_SCHEMAS: { [K in Operation]: z.ZodType<RequestBodies[K]> } = {
  warm: z.object(budget),
  describe: z.object(budget),
  status: statusOptions.extend(budget),
  sync: syncRequest,
  pending: syncRequest.extend(budget),
  "held-views": heldViews.extend(budget),
  find: findQuery.extend(budget),
  "example-vector": exampleVector.extend(budget),
  rank: rank.extend(budget),
  get: read.extend({ id: z.string() }),
  list: read.extend({
    limit: z.number().int().positive().optional(),
    offset: z.number().int().nonnegative().optional(),
  }),
  media: z.object({ ...budget, sha256: hash, filter: z.array(filterTerm).optional() }),
  put,
  patch,
  remove,
};

export interface ErrorBody {
  error: {
    code: GroveIndexErrorCode;
    message: string;
    hint?: string;
    details: Record<string, unknown>;
  };
}

const STATUS: Record<GroveIndexErrorCode, number> = {
  unauthorized: 401,
  token_expired: 401,
  forbidden: 403,
  invalid_input: 400,
  payload_too_large: 413,
  store_settings_invalid: 400,
  source_unclean: 400,
  index_format_unsupported: 409,
  store_locked: 409,
  embedder_changed: 409,
  deadline_exceeded: 504,
  model_missing: 500,
  browser_missing: 500,
  model_unpinned: 500,
  download_failed: 500,
  hash_mismatch: 500,
  decode_failed: 422,
  hash_unresolvable: 422,
  platform_unsupported: 500,
  remote_failed: 500,
  unavailable: 503,
  credential_missing: 500,
  dependency_missing: 500,
  rate_limited: 429,
  quota_exceeded: 429,
  unsupported_media: 415,
};

export const statusFor = (code: GroveIndexErrorCode): number => STATUS[code];

export const isErrorCode = (code: unknown): code is GroveIndexErrorCode =>
  typeof code === "string" && Object.hasOwn(STATUS, code);
