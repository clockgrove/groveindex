import assert from "node:assert/strict";
import { test } from "node:test";
import type { S3Client } from "@aws-sdk/client-s3";
import { probe } from "../../src/bucket-copy.ts";
import { dropS3Upload, listS3Uploads } from "../../src/s3-request.ts";

test("every request of a probe and of the cleaning of uploads has a time limit, and an upload that is gone is ended", async () => {
  const limits: unknown[] = [];
  const root = (answer: () => object) => ({
    client: {
      send: async (_command: unknown, options?: { abortSignal?: AbortSignal }) => {
        limits.push(options?.abortSignal);
        return answer();
      },
    } as unknown as S3Client,
    target: (key: string) => ({ Bucket: "b", Key: `index/${key}` }),
  });
  await assert.rejects(probe(root(() => ({}))), { code: "store_settings_invalid" });
  const Uploads = [{ Key: "index/queue/a", UploadId: "1" }];
  const listed = [];
  for await (const upload of listS3Uploads(root(() => ({ Uploads })))) listed.push(upload);
  assert.deepEqual(listed, [{ key: "queue/a", id: "1" }]);
  const gone = root(() => {
    throw Object.assign(new Error("gone"), { name: "NoSuchUpload" });
  });
  await dropS3Upload(gone, listed[0]!);
  assert.ok(limits.length >= 5 && limits.every((limit) => limit instanceof AbortSignal));
});
