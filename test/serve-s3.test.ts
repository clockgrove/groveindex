import { bearer } from "./helpers/access.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { type CollectionInfo, listCollections } from "../src/collections.ts";
import type { FindResult, PutResult } from "../src/contract.ts";
import * as store from "../src/open-store.ts";
import { sha256Hex } from "../src/source.ts";
import { startS3 } from "./helpers/s3.ts";
import { serveCli } from "./helpers/serve.ts";

test("direct store settings do not enable HTTP for an S3 endpoint", () => {
  const spec = {
    uri: "s3://bucket/index",
    options: { endpoint: "http://127.0.0.1:9000" },
    env: { KEY: "test", SECRET: "test" },
    credentialsEnv: { accessKeyId: "KEY", secretAccessKey: "SECRET" },
  };
  assert.equal(store.storeLocation(spec).storageOptions?.allow_http, undefined);
});

test("serve stores collections in S3, reads a put by hash from a bucket prefix and finds it", async (t) => {
  const { endpoint, region, bucket, credentials, put } = await startS3(t);
  const uri = `s3://${bucket}/index`;
  const words = "red lantern glowing on a wooden porch";
  const bytes = Buffer.from(words);
  const sha256 = sha256Hex(bytes);
  await put(`media/sha256/${sha256}`, bytes);
  const env = {
    AWS_ACCESS_KEY_ID: credentials.accessKeyId,
    AWS_SECRET_ACCESS_KEY: credentials.secretAccessKey,
    AWS_SESSION_TOKEN: undefined,
  };
  const url = await serveCli(
    t,
    [
      "--store",
      uri,
      "--store-endpoint",
      endpoint,
      "--store-region",
      region,
      "--blob-source",
      `s3://${bucket}/media`,
      "--blob-endpoint",
      endpoint,
      "--blob-region",
      region,
      "--blob-credential",
      "accessKeyId=AWS_ACCESS_KEY_ID",
      "--blob-credential",
      "secretAccessKey=AWS_SECRET_ACCESS_KEY",
      "--collection",
      "photos",
    ],
    env,
  );
  const request = async (path: string, body?: unknown) => {
    const response = await fetch(url + path, {
      method: body === undefined ? "GET" : "POST",
      headers: { authorization: `Bearer ${bearer}` },
      body: JSON.stringify(body),
    });
    const text = await response.text();
    assert.equal(response.status, 200, text);
    return JSON.parse(text);
  };
  const documents = { id: "lantern", view: "", sha256, mediaType: "image/png" };
  const written: PutResult = await request("/v1/indexes/photos/put", { documents });
  assert.deepEqual(written.written, ["lantern"]);
  const repeated: PutResult = await request("/v1/indexes/photos/put", {
    documents: { id: "lantern", mediaType: "image/png", bytes: bytes.toString("base64") },
  });
  assert.deepEqual(repeated.unchanged, ["lantern"]);
  const found: FindResult = await request("/v1/indexes/photos/find", { words });
  assert.deepEqual(
    found.hits.map((h) => h.id),
    ["lantern"],
  );
  const { collections }: { collections: CollectionInfo[] } = await request("/v1/collections");
  assert.deepEqual(
    collections.map(({ name, documents }) => [name, documents]),
    [["photos", 1]],
  );
  const fresh = await listCollections(
    store.withServerHttp({
      uri,
      options: { endpoint, region },
      env,
      credentialsEnv: {
        accessKeyId: "AWS_ACCESS_KEY_ID",
        secretAccessKey: "AWS_SECRET_ACCESS_KEY",
      },
    }),
  );
  assert.deepEqual(fresh, collections);
});
