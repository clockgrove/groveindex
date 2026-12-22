import { createHash, randomUUID } from "node:crypto";
import {
  DeleteObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3ServiceException,
} from "@aws-sdk/client-s3";
import { z } from "zod";
import { s3Root } from "./lease.ts";
import { readS3Object } from "./s3-read.ts";

const requestMs = 5_000;
export const resultLimit = 64 * 1024 * 1024;
const record = z.object({ token: z.uuid(), expiresAt: z.int().positive() });
export type IngestClaim = Readonly<z.infer<typeof record> & { shard: string; etag: string }>;

function identity(value: string) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function resultKey(item: string, token: string) {
  return `ingest/staging/${identity(item)}/${z.uuid().parse(token)}`;
}

export class IngestObjects {
  private readonly root: ReturnType<typeof s3Root>;
  private readonly now: () => number;

  constructor(uri: string, options: Record<string, string>, now = Date.now) {
    this.root = s3Root(uri, options);
    this.now = now;
  }

  destroy() {
    this.root.client.destroy();
  }

  private async read(key: string, limit: number) {
    try {
      const { bytes, ETag } = await readS3Object(this.root, key, limit);
      return { bytes, etag: ETag };
    } catch (error) {
      if (error instanceof S3ServiceException && error.name === "NoSuchKey") return;
      throw error;
    }
  }

  private async write(key: string, body: Uint8Array | string, match?: string) {
    const { client, target } = this.root;
    const abortSignal = AbortSignal.timeout(requestMs);
    try {
      const { ETag } = await client.send(
        new PutObjectCommand({
          ...target(key),
          Body: body,
          ...(match ? { IfMatch: match } : { IfNoneMatch: "*" }),
        }),
        { abortSignal },
      );
      abortSignal.throwIfAborted();
      if (!ETag) throw new Error("Missing ingest object ETag");
      return ETag;
    } catch (error) {
      if (error instanceof S3ServiceException && error.$metadata.httpStatusCode === 412) return;
      throw error;
    }
  }

  acquire(shard: string, ttlMs: number) {
    return this.claim(shard, ttlMs);
  }

  renew(claim: IngestClaim, ttlMs: number) {
    return this.claim(claim.shard, ttlMs, claim);
  }

  private async claim(
    shard: string,
    ttlMs: number,
    held?: IngestClaim,
  ): Promise<IngestClaim | undefined> {
    if (!Number.isSafeInteger(ttlMs) || ttlMs <= 0) throw new RangeError("Invalid claim duration");
    const key = `ingest/claims/${identity(shard)}`;
    const current = held ?? (await this.read(key, 4096));
    const now = this.now();
    if (current && "bytes" in current) {
      if (record.parse(JSON.parse(current.bytes.toString())).expiresAt > now) return;
    }
    if (held && held.expiresAt <= now) return;
    const value = record.parse({
      token: held?.token ?? randomUUID(),
      expiresAt: Math.max(now + ttlMs, (held?.expiresAt ?? 0) + 1),
    });
    const etag = await this.write(key, JSON.stringify(value), current?.etag);
    if (etag && value.expiresAt > this.now()) return { shard, ...value, etag };
  }

  /** An immutable object of the queue; writing one that exists changes nothing. */
  async save(name: string, bytes: Uint8Array) {
    await this.write(`ingest/${name}`, bytes);
  }

  async load(name: string) {
    return (await this.read(`ingest/${name}`, resultLimit))?.bytes;
  }

  async drop(name: string) {
    const { client, target } = this.root;
    await client.send(new DeleteObjectCommand(target(`ingest/${name}`)), {
      abortSignal: AbortSignal.timeout(requestMs),
    });
  }

  async stage(item: string, token: string, bytes: Uint8Array) {
    if (bytes.byteLength > resultLimit) throw new RangeError("Ingest result too large");
    return !!(await this.write(resultKey(item, token), bytes));
  }

  /** The size of a result that was written, without reading it. */
  async staged(item: string, token: string) {
    const { client, target } = this.root;
    try {
      const { ContentLength } = await client.send(
        new HeadObjectCommand(target(resultKey(item, token))),
        { abortSignal: AbortSignal.timeout(requestMs) },
      );
      return ContentLength ?? 0;
    } catch (error) {
      if (error instanceof S3ServiceException && error.$metadata.httpStatusCode === 404) return;
      throw error;
    }
  }

  async result(item: string, token: string) {
    return (await this.read(resultKey(item, token), resultLimit))?.bytes;
  }
}
