import assert from "node:assert/strict";
import { test } from "node:test";
import { copyBucket, restoreCopy } from "../../src/folder-copy.ts";

const copy = "s3://bucket/index";
const backup = "s3://bucket/index/snap";

function place(uri: string, endpoint: string) {
  return {
    uri,
    options: { endpoint },
    credentialsEnv: { accessKeyId: "ID", secretAccessKey: "SECRET" },
    env: {},
  };
}

test("restore refuses nested snapshots on equivalent endpoints", async () => {
  for (const [a, b] of [
    ["https://host", "https://host/"],
    ["https://host", "HTTPS://host"],
    ["https://host", "https://HOST"],
    ["https://host", "https://host:443"],
    ["http://localhost", "http://localhost:80"],
    ["https://host/storage", "https://host/storage/"],
  ] as const) {
    await assert.rejects(restoreCopy("latest", place(copy, a), place(backup, b)), {
      code: "store_settings_invalid",
      details: { copy, backup },
    });
  }
});

test("restore accepts the same bucket on distinct services", async () => {
  for (const endpoint of [
    "https://other/storage",
    "https://host:8443/storage",
    "https://host/Storage",
  ]) {
    // Credential validation follows the overlap check and stops before any request.
    await assert.rejects(
      restoreCopy("latest", place(copy, "https://host/storage"), place(backup, endpoint)),
      { code: "credential_missing" },
    );
  }
});

test("the S3 client receives the endpoint used for overlap checks", async (t) => {
  for (const endpoint of ["HTTPS://HOST:443/storage", "https://host/storage/"]) {
    const bucket = copyBucket({
      ...place(copy, endpoint),
      env: { ID: "id", SECRET: "secret" },
    });
    t.after(() => bucket.close());
    const address = await bucket.client.config.endpoint?.();
    assert.equal(address?.protocol, "https:");
    assert.equal(address?.hostname, "host");
    assert.equal(address?.port, undefined);
    assert.equal(address?.path, "/storage/");
  }
});
