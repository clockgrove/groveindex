import { bearer } from "./helpers/access.ts";
import assert from "node:assert/strict";
import { mkdir, rm } from "node:fs/promises";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { GetObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { type CollectionInfo, listCollections } from "../src/collections.ts";
import type { PutWritten } from "../src/contract/documents.ts";
import type { FindResult } from "../src/contract/find.ts";
import * as store from "../src/open-store.ts";
import { sha256Hex } from "../src/source.ts";
import { startS3 } from "./helpers/s3.ts";
import { startConditionalS3 } from "./helpers/conditional-s3.ts";
import { tempDir } from "./helpers/fixture.ts";
import { serveCli, serveProcess } from "./helpers/serve.ts";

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
  const written: PutWritten = await request("/v1/collections/photos/put", { documents });
  assert.deepEqual(written.writtenIds, ["lantern"]);
  const repeated: PutWritten = await request("/v1/collections/photos/put", {
    documents: { id: "lantern", mediaType: "image/png", bytes: bytes.toString("base64") },
  });
  assert.deepEqual(repeated.unchangedIds, ["lantern"]);
  const found: FindResult = await request("/v1/collections/photos/find", { words });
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

test("S3 servers fence a wiped writer and transfer ownership after expiry and SIGTERM", {
  timeout: 240_000,
}, async (t) => {
  const { endpoint, region, bucket, credentials, puts, collide } = await startConditionalS3(t);
  const client = new S3Client({ endpoint, region, credentials, forcePathStyle: true });
  t.after(() => client.destroy());
  const key = "index/_groveindex/lease.json";
  const lease = async () => {
    const response = await client.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
    return JSON.parse(await response.Body!.transformToString()) as {
      epoch: number;
      holder: string;
      expiresAt: number;
    };
  };
  const start = (dir: string) =>
    serveProcess(
      t,
      [
        "--store",
        `s3://${bucket}/index`,
        "--store-endpoint",
        endpoint,
        "--store-region",
        region,
        "--collection",
        "photos",
      ],
      {
        AWS_ACCESS_KEY_ID: credentials.accessKeyId,
        AWS_SECRET_ACCESS_KEY: credentials.secretAccessKey,
        AWS_SESSION_TOKEN: undefined,
        TMPDIR: dir,
        TEMP: dir,
        TMP: dir,
      },
    );
  const write = async (url: string, op: "put" | "remove", payload: unknown) => {
    const response = await fetch(url + "/v1/collections/photos/" + op, {
      method: "POST",
      headers: { authorization: `Bearer ${bearer}` },
      body: JSON.stringify(payload),
    });
    return { status: response.status, body: JSON.parse(await response.text()) };
  };
  const put = (url: string, ...ids: string[]) =>
    write(url, "put", {
      documents: ids.map((id) => ({
        id,
        mediaType: "image/png",
        bytes: Buffer.from(id).toString("base64"),
      })),
    });
  const remove = (url: string, id: string) => write(url, "remove", { ids: [id] });
  const refused = async (url: string, expiresAt: number) => {
    const before = Date.now();
    const { status, body } = await put(url, "refused");
    assert.equal(status, 409, JSON.stringify(body));
    assert.equal(body.error.code, "store_locked");
    const retry = body.error.details.retryAfterMs;
    assert.ok(Number.isInteger(retry) && retry > 0);
    assert.ok(retry >= expiresAt - Date.now() && retry <= expiresAt - before);
  };
  const disk = await tempDir("writer");
  const other = await tempDir("other");
  t.after(async () => {
    for (const dir of [disk, other]) await rm(dir, { recursive: true, force: true });
  });
  const first = await start(disk);
  const second = await start(other);
  const writes: number[] = [];
  // Observe each request at the emulator before forwarding it, without pairing PUTs.
  collide((path) => {
    if (path === key) writes.push(Date.now());
    return false;
  });
  const ids = [["lantern", "cave"], ["bridge"]];
  const results = await Promise.all(ids.map((batch) => put(first.url, ...batch)));
  for (const [i, result] of results.entries()) {
    assert.equal(result.status, 200, JSON.stringify(result.body));
    assert.deepEqual(result.body.writtenIds, ids[i]);
  }
  const updates = puts.filter((p) => p.key === key);
  assert.equal(updates.length, writes.length);
  assert.equal(updates[0]!.ifNoneMatch, "*");
  for (const [i, p] of updates.entries()) {
    assert.equal(p.status, 200);
    if (i > 0) {
      assert.ok(p.ifMatch);
      assert.ok(writes[i]! - writes[i - 1]! >= 1_000);
    }
  }
  const held = await lease();
  assert.equal(held.epoch, 1);
  await refused(second.url, held.expiresAt);
  assert.deepEqual(await lease(), held);

  first.child.kill("SIGKILL");
  await first.closed;
  await rm(disk, { recursive: true, force: true });
  await mkdir(disk);
  await sleep(held.expiresAt - Date.now() + 1);
  const taken = await remove(second.url, "lantern");
  assert.equal(taken.status, 200, JSON.stringify(taken.body));
  assert.equal(taken.body.removed, 1);
  const active = await lease();
  assert.equal(active.epoch, 2);
  assert.notEqual(active.holder, held.holder);
  const fresh = await start(disk);
  await refused(fresh.url, active.expiresAt);
  assert.deepEqual(await lease(), active);

  // Signal during a native commit, before S3 acknowledges its manifest.
  let signalled = false;
  collide((path) => {
    if (!signalled && path.endsWith(".manifest")) signalled = second.child.kill("SIGTERM");
    return false;
  });
  // Shutdown can close the HTTP connection before the final response.
  await remove(second.url, "cave").catch((error) => assert.ok(error instanceof TypeError));
  assert.ok(signalled);
  const [code] = await second.closed;
  const stopped = await lease();
  assert.equal(stopped.epoch, 2);
  if (process.platform === "win32") {
    // Windows terminates the process without delivering a catchable SIGTERM.
    await sleep(stopped.expiresAt - Date.now() + 1);
  } else {
    assert.equal(code, 0);
    assert.ok(stopped.expiresAt <= Date.now());
    assert.ok(Date.now() < active.expiresAt);
  }
  const next = await remove(fresh.url, "bridge");
  assert.equal(next.status, 200, JSON.stringify(next.body));
  assert.equal(next.body.removed, 1);
  const last = await lease();
  assert.equal(last.epoch, 3);
  assert.notEqual(last.holder, active.holder);
});
