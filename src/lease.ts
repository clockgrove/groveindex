import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import {
  GetObjectCommand,
  PutObjectCommand,
  S3Client,
  S3ServiceException,
} from "@aws-sdk/client-s3";
import { z } from "zod";
import { GroveIndexError } from "./errors.ts";
import { readS3Object } from "./s3-read.ts";
import { counted } from "./telemetry.ts";

const record = z.object({
  holder: z.uuid(),
  epoch: z.int().positive(),
  expiresAt: z.int().nonnegative(),
});
type Stored = z.infer<typeof record> & { etag: string };
type Held = Stored & { writtenAt: number };
const LEASE = "_groveindex/lease.json";
const spacingMs = 1_001;
const requestMs = 5_000;

export function s3Root(uri: string, options: Record<string, string>) {
  const root = new URL(uri);
  // Lance decodes valid escapes once and keeps stray percent signs literal.
  const prefix = decodeURIComponent(root.pathname.replace(/%(?![\da-f]{2})/gi, "%25")).replace(
    /^\/+|\/+$/g,
    "",
  );
  const { endpoint, region, aws_access_key_id, aws_secret_access_key, aws_session_token } = options;
  if (
    root.protocol !== "s3:" ||
    !root.hostname ||
    !aws_access_key_id ||
    !aws_secret_access_key ||
    (endpoint &&
      new URL(endpoint).protocol !== "https:" &&
      !(options.allow_http === "true" && new URL(endpoint).protocol === "http:"))
  ) {
    throw new GroveIndexError(
      "store_settings_invalid",
      "Invalid S3 root, endpoint or credentials.",
    );
  }
  const client = new S3Client({
    endpoint,
    region: region ?? "us-east-1",
    ignoreConfiguredEndpointUrls: true,
    forcePathStyle: !!endpoint,
    credentials: {
      accessKeyId: aws_access_key_id,
      secretAccessKey: aws_secret_access_key,
      sessionToken: aws_session_token,
    },
    maxAttempts: 1,
  });
  client.middlewareStack.add(counted as never, { step: "initialize" });
  return {
    client,
    target: (key: string) => ({ Bucket: root.hostname, Key: prefix ? `${prefix}/${key}` : key }),
  };
}

/** The writer's lease as the bucket records it, for any server on the store. */
export async function readLease(uri: string, options: Record<string, string>) {
  const root = s3Root(uri, options);
  try {
    const { bytes } = await readS3Object(root, LEASE, 4096);
    return record.parse(JSON.parse(bytes.toString()));
  } catch (error) {
    if (error instanceof S3ServiceException && error.name === "NoSuchKey") return;
    throw error;
  } finally {
    root.client.destroy();
  }
}

export class LeaseContention extends GroveIndexError {}

function locked(expiry = Date.now() + spacingMs, cause?: unknown, ErrorType = GroveIndexError) {
  return new ErrorType(
    "store_locked",
    "Could not establish exclusive write access to the S3 store.",
    {
      details: { retryAfterMs: Math.max(1, expiry - Date.now()) },
      cause,
    },
  );
}

export class S3Lease {
  readonly holder = randomUUID();
  readonly stepMs: number;
  private readonly durationMs: number;
  private readonly client: S3Client;
  private readonly target: { Bucket: string; Key: string };
  private held?: Held;
  private busy = false;
  private readonly closed = new AbortController();

  private deadline() {
    return AbortSignal.any([this.closed.signal, AbortSignal.timeout(requestMs)]);
  }

  constructor(uri: string, options: Record<string, string>, durationMs = 60_000, stepMs = 30_000) {
    if (
      !Number.isSafeInteger(stepMs) ||
      stepMs <= 0 ||
      !Number.isSafeInteger(durationMs) ||
      durationMs <= Math.max(stepMs, spacingMs)
    )
      throw new RangeError("Invalid lease or step duration");
    this.durationMs = durationMs;
    this.stepMs = stepMs;
    const root = s3Root(uri, options);
    this.client = root.client;
    this.target = root.target(LEASE);
  }

  remainingMs(epoch: number) {
    return this.held?.epoch === epoch ? Math.max(0, this.held.expiresAt - Date.now()) : 0;
  }

  private async read(): Promise<Stored | undefined> {
    const abortSignal = this.deadline();
    try {
      const { Body, ETag, ContentLength } = await this.client.send(
        new GetObjectCommand(this.target),
        {
          abortSignal,
        },
      );
      if (!Body || !("destroy" in Body)) throw locked();
      if (!ETag || !ContentLength || ContentLength > 4096 || abortSignal.aborted) {
        Body.destroy();
        throw locked();
      }
      const abort = () => Body.destroy(abortSignal.reason);
      abortSignal.addEventListener("abort", abort, { once: true });
      try {
        abortSignal.throwIfAborted();
        const value = record.parse(JSON.parse(await Body.transformToString()));
        abortSignal.throwIfAborted();
        return { ...value, etag: ETag };
      } finally {
        abortSignal.removeEventListener("abort", abort);
      }
    } catch (error) {
      if (error instanceof S3ServiceException && error.name === "NoSuchKey") return;
      throw error;
    }
  }

  private async write(epoch: number, expiresAt: number, match?: string): Promise<Held> {
    const abortSignal = this.deadline();
    abortSignal.throwIfAborted();
    const value = record.parse({ holder: this.holder, epoch, expiresAt });
    const { ETag } = await this.client.send(
      new PutObjectCommand({
        ...this.target,
        Body: JSON.stringify(value),
        ...(match ? { IfMatch: match } : { IfNoneMatch: "*" }),
      }),
      { abortSignal },
    );
    abortSignal.throwIfAborted();
    if (!ETag) throw locked(expiresAt);
    return { ...value, etag: ETag, writtenAt: Date.now() };
  }

  private async change<T>(mode: "acquire" | "replace", operation: () => Promise<T>): Promise<T> {
    if (this.busy || this.closed.signal.aborted) throw locked();
    this.busy = true;
    const expiry = this.held?.expiresAt;
    this.held = undefined;
    try {
      return await operation();
    } catch (error) {
      if (error instanceof GroveIndexError) throw error;
      if (
        error instanceof S3ServiceException &&
        [409, 412].includes(error.$metadata.httpStatusCode ?? 0)
      ) {
        let winner: Stored | undefined;
        try {
          winner = await this.read();
        } catch (lookupError) {
          throw locked(
            expiry,
            new AggregateError([error, lookupError], "Lease conflict and winner lookup failed"),
          );
        }
        if (
          mode === "acquire" &&
          winner &&
          winner.holder !== this.holder &&
          winner.expiresAt > Date.now()
        ) {
          throw locked(winner.expiresAt, error, LeaseContention);
        }
        throw locked(winner?.expiresAt, error);
      }
      throw locked(expiry, error);
    } finally {
      this.busy = false;
    }
  }

  async acquire(): Promise<number> {
    if (this.held && this.remainingMs(this.held.epoch) > 0) {
      const epoch = this.held.epoch;
      await this.beforeStep(epoch);
      return epoch;
    }
    return this.change("acquire", async () => {
      const current = await this.read();
      if (current && current.expiresAt > Date.now()) {
        if (current.holder !== this.holder)
          throw locked(current.expiresAt, undefined, LeaseContention);
        throw locked(current.expiresAt);
      }
      // A release timestamps expiry before its PUT. Space takeover from the GET
      // that observed it, even when the release spent time in flight.
      if (current) await sleep(spacingMs, undefined, { signal: this.closed.signal });
      const next = await this.write(
        (current?.epoch ?? 0) + 1,
        Date.now() + this.durationMs,
        current?.etag,
      );
      if (next.expiresAt - Date.now() <= this.stepMs) throw locked(next.expiresAt);
      this.closed.signal.throwIfAborted();
      this.held = next;
      return next.epoch;
    });
  }

  async beforeStep(epoch: number) {
    if (this.remainingMs(epoch) <= this.stepMs) await this.renew(epoch);
  }

  renew(epoch: number) {
    return this.replace(epoch, false);
  }

  async release() {
    if (this.busy) throw locked();
    if (this.held) await this.replace(this.held.epoch, true);
  }

  private async replace(epoch: number, release: boolean) {
    const current = this.held;
    if (!current || current.epoch !== epoch) throw locked();
    await this.change("replace", async () => {
      const wait = current.writtenAt + spacingMs - Date.now();
      if (wait > 0) await sleep(wait, undefined, { signal: this.closed.signal });
      if (Date.now() >= current.expiresAt) {
        if (release) return;
        throw locked();
      }
      const next = await this.write(
        epoch,
        Date.now() + (release ? 0 : this.durationMs),
        current.etag,
      );
      if (release) return;
      if (Date.now() >= current.expiresAt || next.expiresAt - Date.now() <= this.stepMs)
        throw locked(next.expiresAt);
      this.closed.signal.throwIfAborted();
      this.held = next;
    });
  }

  destroy() {
    this.closed.abort();
    this.held = undefined;
    this.client.destroy();
  }
}
