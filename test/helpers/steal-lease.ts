import { randomUUID } from "node:crypto";
import type { TestContext } from "node:test";
import { PutObjectCommand, type S3Client } from "@aws-sdk/client-s3";
import { S3Lease } from "../../src/lease.ts";

/**
 * Gives the lease to another writer once this table has this many new versions, just before its holder looks
 * whether it still has it.
 */
export function stealLease(
  t: TestContext,
  s3: { puts: { key: string }[]; client: S3Client; lease: { Bucket: string; Key: string } },
  table: string,
  versions = 1,
) {
  const start = s3.puts.length;
  const { confirm } = S3Lease.prototype;
  const mock = t.mock.method(
    S3Lease.prototype,
    "confirm",
    async function (this: S3Lease, epoch: number) {
      const made = s3.puts.slice(start).filter(({ key }) => {
        const [name, file] = key.split(".lance/_versions/");
        return file?.endsWith(".manifest") && name!.includes(`/${table}`);
      });
      if (made.length >= versions) {
        mock.mock.restore();
        await s3.client.send(
          new PutObjectCommand({
            ...s3.lease,
            Body: JSON.stringify({ holder: randomUUID(), epoch: epoch + 1, expiresAt: 0 }),
          }),
        );
      }
      return confirm.call(this, epoch);
    },
  );
}
