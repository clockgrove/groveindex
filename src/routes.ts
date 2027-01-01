/** The HTTP paths, operation names and error codes a client and a server share. Loads no `node:` module. */
import type { IngestJobAction } from "./contract/jobs.ts";
import type { ReindexAction } from "./contract/reindex.ts";
import type { GroveIndexErrorCode } from "./errors.ts";

export const OPERATIONS = [
  "warm",
  "describe",
  "status",
  "sync",
  "pending",
  "held-views",
  "held-documents",
  "find",
  "example-vector",
  "outliers",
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

export const CAPABILITIES_PATH = "/v1/capabilities";

/** GET; answers `{ collections: CollectionInfo[] }`, the collections of every served store, sorted by name. */
export const COLLECTIONS_PATH = "/v1/collections";

/** GET lists the snapshots of the index, POST takes one, and DELETE with an id after it deletes that one. */
export const SNAPSHOTS_PATH = "/v1/snapshots";

/** POST; a find over the collections its body names. */
export const FIND_PATH = "/v1/find";

/** GET; the OpenAPI document of these paths. */
export const OPENAPI_PATH = "/v1/openapi.json";

/** What a server can do beyond the contract's operations. */
export interface Capabilities {
  /** The server's package version. */
  version: string;
  /** True when the server reads a view sent as `sha256` and `mediaType` alone from its blob source. */
  resolvesHashes: boolean;
}

export const JOB_ACTIONS = ["pause", "resume", "cancel"] as const;

/** GET for a job's status; POST with an action after it to control the job. */
export const jobPath = (collection: string, id: string, action?: IngestJobAction): string =>
  `/v1/collections/${encodeURIComponent(collection)}/jobs/${encodeURIComponent(id)}${action ? `/${action}` : ""}`;

/** GET for the plan and the state of a change of embedders; POST with an action after it. */
export const REINDEX_PATH = "/v1/reindex";
export const REINDEX_ACTIONS = [
  "start",
  "switch",
  "back",
  "finish",
] as const satisfies readonly ReindexAction[];
export const reindexPath = (action: ReindexAction): string => `${REINDEX_PATH}/${action}`;

/** A part of a collection: GET or HEAD asks whether the server holds it, PUT sends its bytes. */
export const partPath = (collection: string, part: string): string =>
  `/v1/collections/${encodeURIComponent(collection)}/parts/${part}`;

export const operationPath = (collection: string, op: Operation): string =>
  `/v1/collections/${encodeURIComponent(collection)}/${op}`;

export interface ErrorBody {
  error: {
    code: GroveIndexErrorCode | (string & {});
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
  not_found: 404,
  conflict: 409,
  payload_too_large: 413,
  store_settings_invalid: 400,
  source_unclean: 400,
  index_format_unsupported: 409,
  store_locked: 409,
  disk_full: 507,
  store_corrupt: 500,
  version_unsupported: 409,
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
  native_missing: 500,
  rate_limited: 429,
  quota_exceeded: 429,
  unsupported_media: 415,
  internal: 500,
};

export const statusFor = (code: GroveIndexErrorCode | (string & {})): number =>
  isErrorCode(code) ? STATUS[code] : 500;

export const isErrorCode = (code: unknown): code is GroveIndexErrorCode =>
  typeof code === "string" && Object.hasOwn(STATUS, code);
