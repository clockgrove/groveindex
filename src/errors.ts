/** A structured failure of GroveIndex. `code` is stable; `hint` names the fix. */
export type GroveIndexErrorCode =
  | "deadline_exceeded"
  | "model_missing"
  | "model_unpinned"
  | "download_failed"
  | "hash_mismatch"
  | "hash_unresolvable"
  | "invalid_input"
  | "not_found"
  | "conflict"
  | "payload_too_large"
  | "store_settings_invalid"
  | "platform_unsupported"
  | "index_format_unsupported"
  | "store_locked"
  | "disk_full"
  | "store_corrupt"
  | "version_unsupported"
  | "embedder_changed"
  | "source_unclean"
  | "unauthorized"
  | "token_expired"
  | "forbidden"
  | "remote_failed"
  | "unavailable"
  | "credential_missing"
  | "dependency_missing"
  | "rate_limited"
  | "quota_exceeded"
  | "unsupported_media"
  | "decode_failed"
  | "browser_missing"
  | "internal";

export class GroveIndexError extends Error {
  /** A code this version defines, or one a later server defines. */
  readonly code: GroveIndexErrorCode | (string & {});
  readonly hint: string | undefined;
  readonly details: Record<string, unknown>;
  constructor(
    code: GroveIndexErrorCode | (string & {}),
    message: string,
    options: { hint?: string; details?: Record<string, unknown>; cause?: unknown } = {},
  ) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = "GroveIndexError";
    this.code = code;
    this.hint = options.hint;
    this.details = options.details ?? {};
  }
}

// What LanceDB says of a file that is missing, cut short or not its own. Where it knew the file's
// layout before the bytes changed, its decoder fails in many ways, each with its place in the source.
const DAMAGE =
  /corrupt file|\/lance-encoding-[^/]+\/src\/|task \d+ panicked with message|Invalid format|failed to fill whole buffer|Not found: .*\.lance|Invalid range \S+ for object|Dataset at path .* was not found/;

/** Whether the database failed because a stored file is missing or unreadable. */
export const isDamage = (error: unknown): error is Error =>
  error instanceof Error && !(error instanceof GroveIndexError) && DAMAGE.test(error.message);

/** What to do with a damaged index that has no copy. */
export const REBUILD = "Rebuild it: `gidx index --rebuild`, or a sync with `rebuild: true`.";

/** `store_corrupt` for a database error that a damaged file caused, else the error itself. */
export function damaged(error: unknown, hint = REBUILD): unknown {
  if (!isDamage(error)) return error;
  const table = /([\w-]+)\.lance\//.exec(error.message)?.[1];
  return new GroveIndexError(
    "store_corrupt",
    "The index is damaged: one of its files is missing or unreadable.",
    {
      hint,
      ...(table !== undefined && { details: { table } }),
      cause: error,
    },
  );
}
