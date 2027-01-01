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
  | "native_missing"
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

/**
 * The errors that say where the index folder is, for the one who runs the program: in `details.path`
 * and at the end of the message, after a colon.
 */
const AT_FOLDER: string[] = ["disk_full", "store_corrupt"] satisfies GroveIndexErrorCode[];

/** What a caller is told of an error, and the folder that it named, which only the log gets. */
export function forCaller({ code, message, hint, details }: GroveIndexError) {
  const { path, ...rest } = details;
  const folder = AT_FOLDER.includes(code) && typeof path === "string" ? path : undefined;
  return {
    folder,
    error: {
      code,
      message: message.endsWith(`: ${folder}`)
        ? `${message.slice(0, -2 - folder!.length)}.`
        : message,
      ...(hint !== undefined && { hint }),
      details: folder === undefined ? details : rest,
    },
  };
}

/** An error of the index's bucket for a key that does not run the server: not what the bucket says. */
export const withoutBucketText = ({ code }: { code: string }) => ({
  code,
  message:
    "The index's bucket cannot be used now. The server's status says why to a key that may write everything.",
});

// What LanceDB says of a file that is missing, cut short or not its own.
const DAMAGE =
  /corrupt file|Invalid format|failed to fill whole buffer|Not found: .*\.lance|Invalid range \S+ for object|Dataset at path .* was not found/;
// Where it knew a file's layout before the bytes changed, its decoder fails in many other ways.
const DECODER = /[/\\]lance-(encoding|file)-[^/\\]+[/\\]src[/\\]|task \d+ panicked with message/;

/** Whether the database failed because a stored file is missing or unreadable. */
export const isDamage = (error: unknown): error is Error =>
  error instanceof Error &&
  !(error instanceof GroveIndexError) &&
  (DAMAGE.test(error.message) ||
    (DECODER.test(error.message) && !/\(os error \d+\)/.test(error.message)));

/** What to do with a damaged index that has no copy. */
export const REBUILD = "Rebuild it: `gidx index --rebuild`, or a sync with `rebuild: true`.";

/** `store_corrupt` for a database error that a damaged file caused, else the error itself. */
export function damaged(error: unknown, hint = REBUILD): unknown {
  if (!isDamage(error)) return error;
  const table = /([\w-]+)\.lance[/\\]/.exec(error.message)?.[1];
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
