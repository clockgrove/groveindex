import assert from "node:assert/strict";
import { test } from "node:test";
import { copyBucket, restoreCopy } from "../../src/folder-copy.ts";

function place(uri: string) {
  return {
    uri,
    credentialsEnv: { accessKeyId: "ID", secretAccessKey: "SECRET" },
    env: {},
  };
}

test("restore refuses overlapping snapshot and copy request targets", async (t) => {
  const copy = "s3://bucket/books";
  for (const [uri, prefix] of [
    ["s3://bucket/books/queue/snap", "books/queue/snap/"],
    ["s3://bucket//books/queue/snap", "books/queue/snap/"],
    ["s3://bucket///books///", "books/"],
    ["s3://bucket/%2Fbooks%2Fqueue/snap%2F", "books/queue/snap/"],
    ["s3://bucket:9000/books", "books/"],
    ["s3://bucket/old/../books?version=1", "books/"],
    ["s3://bucket////", ""],
  ] as const) {
    const bucket = copyBucket({ ...place(uri), env: { ID: "id", SECRET: "secret" } });
    t.after(() => bucket.close());
    assert.deepEqual(bucket.target("current"), { Bucket: "bucket", Key: `${prefix}current` });
    for (const [a, b] of [
      [copy, uri],
      [uri, copy],
    ] as const) {
      await assert.rejects(restoreCopy("latest", place(a), place(b)), {
        code: "store_settings_invalid",
        details: { copy: a, backup: b },
      });
    }
  }

  // Distinct targets get as far as credential validation, without sending requests.
  for (const uri of [
    "s3://other/books/queue",
    "s3://bucket/books/queue2",
    "s3://bucket/books//queue",
  ]) {
    await assert.rejects(restoreCopy("latest", place("s3://bucket/books/queue"), place(uri)), {
      code: "credential_missing",
    });
  }
});
