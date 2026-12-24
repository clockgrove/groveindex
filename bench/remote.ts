/**
 * The bucket the benches work on. It comes from `BENCH_REMOTE_BUCKET` (a bucket name, or a
 * `file://` folder for an offline run), `BENCH_REMOTE_ENDPOINT` (required for a bucket name),
 * `BENCH_REMOTE_REGION` (default "auto"), `BENCH_REMOTE_PREFIX` (optional: the prefix to write
 * under, default a fresh one), and the keys from `AWS_ACCESS_KEY_ID` / `AWS_SECRET_ACCESS_KEY`,
 * which are never printed.
 */
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { ObjectStoreSettings } from "../src/index.ts";

const BUCKET_NAME = /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/;
/** Path segments of letters, digits, `.`, `_` and `-`, joined by `/`; none empty, `.` or `..`. */
const PREFIX = /^(?!\.{1,2}(?:\/|$))[A-Za-z0-9._-]+(?:\/(?!\.{1,2}(?:\/|$))[A-Za-z0-9._-]+)*$/;

/** Where the remote index lives: a bucket name with its endpoint, or a `file://` folder. */
export interface RemoteTarget {
  bucket: string;
  endpoint?: string;
  region?: string;
  /** The prefix the run writes under; a fresh one (freshPrefix) when unset. */
  prefix?: string;
  env: Record<string, string | undefined>;
}

/** Reads the target from the environment, naming the missing variable when one is. */
export function targetFromEnv(env: Record<string, string | undefined>): RemoteTarget {
  const bucket = env.BENCH_REMOTE_BUCKET;
  if (!bucket) throw new Error("Set BENCH_REMOTE_BUCKET to a bucket name or a file:// folder");
  const prefix = env.BENCH_REMOTE_PREFIX || undefined;
  if (prefix !== undefined && !PREFIX.test(prefix)) {
    throw new Error(
      "BENCH_REMOTE_PREFIX must be path segments of letters, digits, '.', '_' and '-' joined by '/'",
    );
  }
  if (bucket.startsWith("file://")) return { bucket, prefix, env };
  if (!BUCKET_NAME.test(bucket)) {
    throw new Error("BENCH_REMOTE_BUCKET is neither a bucket name nor a file:// URL");
  }
  const endpoint = env.BENCH_REMOTE_ENDPOINT;
  if (!endpoint) throw new Error("Set BENCH_REMOTE_ENDPOINT to the bucket's https endpoint");
  if (!/^https:\/\/[^/\s]+$/.test(endpoint)) {
    throw new Error("BENCH_REMOTE_ENDPOINT must be an https URL without a path");
  }
  for (const name of ["AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY"]) {
    if (!env[name]) throw new Error(`Set ${name}`);
  }
  return { bucket, endpoint, region: env.BENCH_REMOTE_REGION || "auto", prefix, env };
}

export function storeSpec(
  target: RemoteTarget,
  prefix: string,
): ObjectStoreSettings & { env?: Record<string, string | undefined> } {
  if (target.bucket.startsWith("file://")) {
    return { uri: pathToFileURL(join(fileURLToPath(target.bucket), prefix)).href };
  }
  return {
    uri: `s3://${target.bucket}/${prefix}`,
    options: { endpoint: target.endpoint as string, region: target.region as string },
    credentialsEnv: { accessKeyId: "AWS_ACCESS_KEY_ID", secretAccessKey: "AWS_SECRET_ACCESS_KEY" },
    env: target.env,
  };
}

export function freshPrefix(now: Date = new Date()): string {
  const time = now
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\.\d+Z$/, "Z");
  return `groveindex-bench/${time}-${randomBytes(4).toString("hex")}`;
}
