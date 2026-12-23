import { randomUUID } from "node:crypto";
import { HeadObjectCommand, S3ServiceException } from "@aws-sdk/client-s3";
import { z } from "zod";
import { type IngestResults, itemName, resultName } from "./ingest-files.ts";
import { s3Root } from "./lease.ts";
import {
  dropS3Object,
  listS3Objects,
  putS3Object,
  readS3Object,
  repeatable,
  type Admit,
} from "./s3-request.ts";

export const resultLimit = 64 * 1024 * 1024;
const record = z.object({ token: z.uuid(), expiresAt: z.int().positive() });
export type IngestClaim = Readonly<z.infer<typeof record> & { shard: string; etag: string }>;

function resultKey(item: string, token: string) {
  return `ingest/${resultName(item, z.uuid().parse(token))}`;
}

export class IngestObjects implements IngestResults {
  private readonly root: ReturnType<typeof s3Root>;
  private readonly now: () => number;

  constructor(uri: string, options: Record<string, string>, now = Date.now) {
    this.root = s3Root(uri, options);
    this.now = now;
  }

  destroy() {
    this.root.client.destroy();
  }

  private async read(key: string, limit: number, admit?: Admit) {
    try {
      const { bytes, ETag } = await readS3Object(this.root, key, limit, undefined, admit);
      return { bytes, etag: ETag };
    } catch (error) {
      if (error instanceof S3ServiceException && error.name === "NoSuchKey") return;
      throw error;
    }
  }

  private async write(key: string, body: Uint8Array | string, match?: string) {
    try {
      const etag = await putS3Object(this.root, key, body, { match });
      if (!etag) throw new Error("Missing ingest object ETag");
      return etag;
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
    const key = `ingest/claims/${itemName(shard)}`;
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

  async load(name: string, admit?: Admit) {
    return (await this.read(`ingest/${name}`, resultLimit, admit))?.bytes;
  }

  async has(name: string) {
    return (await this.size(`ingest/${name}`)) !== undefined;
  }

  async has(name: string) {
    return (await this.size(`ingest/${name}`)) !== undefined;
  }

  async drop(name: string) {
    await dropS3Object(this.root, `ingest/${name}`);
  }

  async *list() {
    for await (const { key, at } of listS3Objects(this.root, "ingest/"))
      yield { name: key.slice("ingest/".length), at };
  }

  async stage(item: string, token: string, bytes: Uint8Array) {
    if (bytes.byteLength > resultLimit) throw new RangeError("Ingest result too large");
    return !!(await this.write(resultKey(item, token), bytes));
  }

  staged(item: string, token: string) {
    return this.size(resultKey(item, token));
  }

  private async size(key: string) {
    const { client, target } = this.root;
    try {
      const command = new HeadObjectCommand(target(key));
      const { ContentLength } = await repeatable((abortSignal) =>
        client.send(command, { abortSignal }),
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

  async discard(item: string, token: string) {
    await dropS3Object(this.root, resultKey(item, token));
  }
}
