import { setTimeout as sleep } from "node:timers/promises";
import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  type S3Client,
  S3ServiceException,
} from "@aws-sdk/client-s3";
import { GroveIndexError } from "./errors.ts";

const requestMs = 5_000;
const reads = 3;
const pauseMs = 100;

const DROPPED = new Set([
  "EAI_AGAIN",
  "ECONNABORTED",
  "ECONNREFUSED",
  "ECONNRESET",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "EPIPE",
  "ERR_STREAM_PREMATURE_CLOSE",
  "ETIMEDOUT",
]);

type Target = { Bucket: string; Key: string };

/** The connection was lost or the request timed out, so what the bucket did is unknown. */
class Dropped extends GroveIndexError {
  constructor(cause: unknown) {
    super("unavailable", "The connection to object storage was lost.", {
      hint: "Try again. If it keeps failing, check the network and the endpoint.",
      cause,
    });
  }
}

const status = (error: unknown) =>
  error instanceof S3ServiceException ? error.$metadata.httpStatusCode : undefined;

/** The store refused a request because too many came at once. */
export const refusedForPace = (error: unknown) =>
  status(error) === 429 || (error instanceof S3ServiceException && error.name === "SlowDown");

/** Sends one request. `closed` ends it for good; a lost connection or a timeout throws `Dropped`. */
async function once<T>(run: (signal: AbortSignal) => Promise<T>, closed?: AbortSignal): Promise<T> {
  const timeout = AbortSignal.timeout(requestMs);
  const signal = closed ? AbortSignal.any([closed, timeout]) : timeout;
  try {
    signal.throwIfAborted();
    const value = await run(signal);
    signal.throwIfAborted();
    return value;
  } catch (error) {
    if (closed?.aborted || status(error) !== undefined) throw error;
    const code = (error as { code?: unknown } | undefined)?.code;
    if (timeout.aborted || (typeof code === "string" && DROPPED.has(code)))
      throw new Dropped(error);
    throw error;
  }
}

/** Sends a request that is safe to repeat, again when its connection is lost. */
export async function repeatable<T>(
  run: (signal: AbortSignal) => Promise<T>,
  closed?: AbortSignal,
): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await once(run, closed);
    } catch (error) {
      if (!(error instanceof Dropped) || attempt === reads) throw error;
      await sleep(pauseMs * attempt, undefined, { signal: closed });
    }
  }
}

export async function readS3Object(
  { client, target }: { client: S3Client; target: (key: string) => Target },
  key: string,
  limit: number,
  closed?: AbortSignal,
) {
  return repeatable(async (abortSignal) => {
    const { Body, ETag, ContentLength } = await client.send(new GetObjectCommand(target(key)), {
      abortSignal,
    });
    if (!Body || !("destroy" in Body)) throw new Error("Missing S3 object body");
    if (!ETag || ContentLength === undefined || ContentLength > limit || abortSignal.aborted) {
      Body.destroy();
      throw new Error("Invalid S3 object");
    }
    const abort = () => Body.destroy(abortSignal.reason);
    abortSignal.addEventListener("abort", abort, { once: true });
    try {
      const bytes = Buffer.from(await Body.transformToByteArray());
      if (bytes.length !== ContentLength) throw new Error("Incomplete S3 object");
      return { bytes, ETag };
    } finally {
      abortSignal.removeEventListener("abort", abort);
    }
  }, closed);
}

type Root = { client: S3Client; target: (key: string) => Target };

/** The objects whose keys start with `prefix`, named below the root, and when each was written. */
export async function* listS3Objects(
  { client, target }: Root,
  prefix: string,
): AsyncIterable<{ key: string; at: number }> {
  const { Bucket, Key } = target(prefix);
  const above = Key.length - prefix.length;
  let ContinuationToken: string | undefined;
  do {
    const page = await repeatable((abortSignal) =>
      client.send(new ListObjectsV2Command({ Bucket, Prefix: Key, ContinuationToken }), {
        abortSignal,
      }),
    );
    for (const { Key: key, LastModified } of page.Contents ?? [])
      if (key && LastModified) yield { key: key.slice(above), at: LastModified.getTime() };
    ContinuationToken = page.IsTruncated ? page.NextContinuationToken : undefined;
  } while (ContinuationToken);
}

export async function dropS3Object({ client, target }: Root, key: string): Promise<void> {
  const command = new DeleteObjectCommand(target(key));
  await repeatable((abortSignal) => client.send(command, { abortSignal }));
}

/**
 * Writes an object that must be new, or still have the ETag `match`, and returns its ETag. When the
 * connection is lost, the object is read back: a write that landed is done, and one that has not is
 * sent once more under the same condition, so it can never replace another writer's object. The
 * content must identify its writer, or be the same whoever writes it. `check` runs before the second
 * send, and throws if the caller may no longer write. `again` says that an earlier send of this content
 * under this condition ended without a sure answer, so a failed condition can be its doing.
 */
export async function putS3Object(
  root: { client: S3Client; target: (key: string) => Target },
  key: string,
  content: Uint8Array | string,
  {
    match,
    closed,
    check,
    again,
  }: { match?: string; closed?: AbortSignal; check?: () => void; again?: boolean } = {},
): Promise<string | undefined> {
  const Body = Buffer.from(content as Uint8Array);
  const send = () =>
    once(async (abortSignal) => {
      const command = new PutObjectCommand({
        ...root.target(key),
        Body,
        ...(match ? { IfMatch: match } : { IfNoneMatch: "*" }),
      });
      return (await root.client.send(command, { abortSignal })).ETag;
    }, closed);
  const landed = async () => {
    const size = await repeatable(async (abortSignal) => {
      try {
        const command = new HeadObjectCommand(root.target(key));
        return (await root.client.send(command, { abortSignal })).ContentLength;
      } catch (error) {
        if (status(error) === 404) return;
        throw error;
      }
    }, closed);
    if (size !== Body.length) return;
    const found = await readS3Object(root, key, size, closed);
    return found.bytes.equals(Body) ? found.ETag : undefined;
  };
  const failed = (error: unknown) => [409, 412].includes(status(error) ?? 0);
  try {
    return await send();
  } catch (error) {
    if (!(error instanceof Dropped) && !(again && failed(error))) throw error;
    const first = await landed();
    if (first) return first;
    if (!(error instanceof Dropped)) throw error;
  }
  check?.();
  try {
    return await send();
  } catch (error) {
    // The first send can land late, and the second then fails its condition.
    if (!(error instanceof Dropped) && !failed(error)) throw error;
    const second = await landed();
    if (second) return second;
    throw error;
  }
}
