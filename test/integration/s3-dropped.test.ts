import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { readS3Object, TooLarge } from "../../src/s3-request.ts";
import { noBucket, throughBucket } from "../helpers/bucket.ts";

async function bucket(t: TestContext) {
  const s3 = await throughBucket(t);
  const { endpoint, region, credentials } = s3;
  const client = new S3Client({
    endpoint,
    region,
    credentials,
    forcePathStyle: true,
    maxAttempts: 1,
  });
  t.after(() => client.destroy());
  const root = {
    client,
    target: (key: string) => ({ Bucket: s3.bucket, Key: `${s3.prefix}/index/${key}` }),
  };
  const read = async (key: string) => (await readS3Object(root, key, 1024)).bytes.toString();
  return { s3, root, read };
}

test("a read whose connection drops is sent again, and one that keeps failing has a code", {
  skip: noBucket,
}, async (t) => {
  const { s3, root, read } = await bucket(t);
  await root.client.send(new PutObjectCommand({ ...root.target("a"), Body: "text" }));
  for (const when of ["before", "after"] as const) {
    s3.drop("GET", "/a", when, 2);
    assert.equal(await read("a"), "text");
  }
  s3.drop("GET", "/a", "before", 3);
  await assert.rejects(read("a"), { code: "unavailable" });
  // One that is larger than the caller takes is not read.
  await root.client.send(new PutObjectCommand({ ...root.target("b"), Body: "x".repeat(1025) }));
  await assert.rejects(read("b"), TooLarge);
});
