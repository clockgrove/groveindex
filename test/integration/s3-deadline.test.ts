import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { openBlobSource } from "../../src/blob-source.ts";
import { withDeadline } from "../../src/deadline.ts";
import { noBucket, throughBucket } from "../helpers/bucket.ts";

for (const stage of ["request", "body"]) {
  test(`aborting a blob read disconnects the S3 ${stage}`, {
    timeout: 15_000,
    skip: noBucket,
  }, async (t) => {
    const s3 = await throughBucket(t);
    const hash = "a".repeat(64);
    await s3.put(`media/sha256/${hash}`, Buffer.from("partial"));
    const stalled = s3.stall("GET", hash, stage === "body");
    const blobs = await openBlobSource({
      uri: `${s3.root}/media`,
      options: { endpoint: s3.endpoint, region: s3.region },
      credentialsEnv: { accessKeyId: "ID", secretAccessKey: "SECRET" },
      env: { ID: s3.credentials.accessKeyId, SECRET: s3.credentials.secretAccessKey },
    });
    const controller = new AbortController();
    const read = withDeadline({ signal: controller.signal }, () => blobs.read(hash));
    await stalled.began;
    assert.equal(s3.requests[0]?.split("?")[0], `GET /media/sha256/${hash}`);
    // Give the SDK time to hand the open response to GroveStore.
    if (stage === "body") await delay(100);
    controller.abort();
    await assert.rejects(read, { code: "deadline_exceeded" });
    await stalled.ended;
  });
}
