import assert from "node:assert/strict";
import { test } from "node:test";
import { GetObjectCommand, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { startConditionalS3 } from "./helpers/conditional-s3.ts";

test("conditional S3 PUT admits one creator and rejects stale replacements", async (t) => {
  const { endpoint, region, credentials, bucket, collide, puts } = await startConditionalS3(t);
  const client = new S3Client({ endpoint, region, credentials, forcePathStyle: true });
  t.after(() => client.destroy());
  const target = { Bucket: bucket, Key: "index/1.manifest" };
  const create = (Body: string) =>
    client.send(new PutObjectCommand({ ...target, Body, IfNoneMatch: "*" }));
  collide((key) => key === target.Key);
  const results = await Promise.allSettled([create("first"), create("second")]);
  const winner = results.find((result) => result.status === "fulfilled");
  assert.ok(winner?.value.ETag);
  assert.equal(
    results.find((result) => result.status === "rejected")?.reason.name,
    "PreconditionFailed",
  );
  assert.deepEqual(
    puts.map((put) => put.status),
    [200, 412],
  );

  const replace = (Body: string) =>
    client.send(new PutObjectCommand({ ...target, Body, IfMatch: winner.value.ETag }));
  await replace("new");
  await assert.rejects(replace("stale"), { name: "PreconditionFailed" });
  const object = await client.send(new GetObjectCommand(target));
  assert.equal(await object.Body?.transformToString(), "new");
});
