/** A structured failure of GroveIndex. `code` is stable; `hint` names the fix. */
export type GroveIndexErrorCode =
  | "deadline_exceeded"
  | "model_missing"
  | "model_unpinned"
  | "download_failed"
  | "hash_mismatch"
  | "hash_unresolvable"
  | "invalid_input"
  | "payload_too_large"
  | "store_settings_invalid"
  | "platform_unsupported"
  | "index_format_unsupported"
  | "store_locked"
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
  | "browser_missing";

export class GroveIndexError extends Error {
  readonly code: GroveIndexErrorCode;
  readonly hint: string | undefined;
  readonly details: Record<string, unknown>;
  constructor(
    code: GroveIndexErrorCode,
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
