import assert from "node:assert/strict";
import { test } from "node:test";
import { copyBucket, restoreCopy } from "../../src/folder-copy.ts";

function place(uri: string) {
  return {
    uri,
    options: {},
    credentialsEnv: { accessKeyId: "ID", secretAccessKey: "SECRET" },
    env: { ID: "id", SECRET: "secret" },
  };
}

const malformed = ["s3://bucket/100%/index", "s3://bucket/50%zz"];

function invalid(uri: string) {
  return {
    code: "store_settings_invalid",
    message: new RegExp(`${uri}.*%.*%25`),
  };
}

test("the copy refuses malformed percent encoding", () => {
  for (const uri of malformed) assert.throws(() => copyBucket(place(uri)), invalid(uri));
});

test("snapshot restore refuses malformed percent encoding in the snapshot address", async () => {
  for (const uri of malformed) {
    await assert.rejects(
      restoreCopy("latest", place("s3://bucket/copy"), place(uri)),
      invalid(uri),
    );
  }
});

test("the copy decodes percent signs and spaces in object keys", (t) => {
  for (const [uri, prefix] of [
    ["s3://bucket/100%25/index", "100%/index/"],
    ["s3://bucket/my%20index", "my index/"],
    ["s3://bucket////", ""],
    ["s3://bucket//%2Fone///two%2F//", "one///two/"],
  ] as const) {
    const bucket = copyBucket(place(uri));
    t.after(() => bucket.close());
    assert.deepEqual(bucket.target("current"), { Bucket: "bucket", Key: `${prefix}current` });
  }
});
