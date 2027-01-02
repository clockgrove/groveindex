import { setTimeout as sleep } from "node:timers/promises";
import {
  AbortMultipartUploadCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListMultipartUploadsCommand,
  type ListMultipartUploadsCommandOutput,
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
  constructor(cause: unknown, message = "The connection to object storage was lost.") {
    super("unavailable", message, {
      hint: "Try again. If it keeps failing, check the network and the endpoint.",
      cause,
    });
  }
}

export class BucketTimeout extends Dropped {
  constructor(cause?: unknown) {
    super(cause, "The bucket did not answer in time.");
  }
}

/** An object that is larger than what it is read for can be. */
export class TooLarge extends Error {}

const status = (error: unknown) =>
  error instanceof S3ServiceException ? error.$metadata.httpStatusCode : undefined;

export function connectionLoss(error: unknown) {
  const code = (error as { code?: unknown } | undefined)?.code;
  if (typeof code === "string" && DROPPED.has(code) && status(error) === undefined)
    return new Dropped(error);
}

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
    if (timeout.aborted) throw new BucketTimeout(error);
    throw connectionLoss(error) ?? error;
  }
}

/** Sends a request that is safe to repeat, again when its connection is lost. */
export async function repeatable<T>(
  run: (signal: AbortSignal) => Promise<T>,
  closed?: AbortSignal,
): Promise<T> {
  return retryDropped(() => once(run, closed), closed);
}

/** The caller sets a deadline for each attempt, fixed for requests and renewed for downloads. */
export async function retryDropped<T>(run: () => Promise<T>, closed?: AbortSignal): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await run();
    } catch (error) {
      if (closed?.aborted || !(error instanceof Dropped) || attempt === reads) throw error;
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
      if (ContentLength !== undefined && ContentLength > limit)
        throw new TooLarge("Invalid S3 object");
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

/** The objects whose keys start with `prefix`, named below the root, with their sizes and when each was written. */
export async function* listS3Objects(
  { client, target }: Root,
  prefix: string,
  closed?: AbortSignal,
): AsyncIterable<{ key: string; at: number; size: number }> {
  const { Bucket, Key } = target(prefix);
  const above = Key.length - prefix.length;
  let ContinuationToken: string | undefined;
  do {
    const page = await repeatable(
      (abortSignal) =>
        client.send(new ListObjectsV2Command({ Bucket, Prefix: Key, ContinuationToken }), {
          abortSignal,
        }),
      closed,
    );
    for (const { Key: key, LastModified, Size = 0 } of page.Contents ?? [])
      if (key && LastModified)
        yield { key: key.slice(above), at: LastModified.getTime(), size: Size };
    ContinuationToken = page.IsTruncated ? page.NextContinuationToken : undefined;
  } while (ContinuationToken);
}

export async function dropS3Object(
  { client, target }: Root,
  key: string,
  closed?: AbortSignal,
): Promise<void> {
  const command = new DeleteObjectCommand(target(key));
  await repeatable((abortSignal) => client.send(command, { abortSignal }), closed);
}

/** A multipart upload that was started and neither completed nor ended. */
export type S3Upload = { key: string; id: string };

/** The unfinished multipart uploads, with their keys named below the root. */
export async function* listS3Uploads(
  { client, target }: Root,
  closed?: AbortSignal,
): AsyncIterable<S3Upload> {
  const { Bucket, Key: Prefix } = target("");
  for (let at: { KeyMarker?: string; UploadIdMarker?: string } | undefined = {}; at; ) {
    const command = new ListMultipartUploadsCommand({ Bucket, Prefix, ...at });
    const page: ListMultipartUploadsCommandOutput = await repeatable(
      (abortSignal) => client.send(command, { abortSignal }),
      closed,
    );
    for (const { Key, UploadId } of page.Uploads ?? [])
      if (Key && UploadId) yield { key: Key.slice(Prefix.length), id: UploadId };
    at = page.IsTruncated
      ? { KeyMarker: page.NextKeyMarker, UploadIdMarker: page.NextUploadIdMarker }
      : undefined;
  }
}

/** Ends an unfinished upload. One that is gone already is ended. */
export async function dropS3Upload(
  { client, target }: Root,
  { key, id }: S3Upload,
  closed?: AbortSignal,
): Promise<void> {
  const command = new AbortMultipartUploadCommand({ ...target(key), UploadId: id });
  await repeatable((abortSignal) => client.send(command, { abortSignal }), closed).catch(
    (error) => {
      if ((error as { name?: unknown }).name !== "NoSuchUpload") throw error;
    },
  );
}
