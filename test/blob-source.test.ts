import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmod, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { openBlobSource } from "../src/blob-source.ts";
import { GroveIndexError } from "../src/errors.ts";
import { stubS3 } from "./helpers/blob-stores.ts";
import { cleanup, tempDir } from "./helpers/fixture.ts";

const hashOf = (b: Buffer): string => createHash("sha256").update(b).digest("hex");
const PRESENT = Buffer.from("present bytes");
const PRESENT_HASH = hashOf(PRESENT);
const FORBIDDEN_HASH = hashOf(Buffer.from("forbidden bytes"));
const ABSENT_HASH = hashOf(Buffer.from("absent"));

const dirs: string[] = [];
after(async () => {
  await cleanup(...dirs);
});

async function expectCode(fn: () => unknown, code: string): Promise<GroveIndexError> {
  try {
    await fn();
  } catch (e) {
    assert.ok(e instanceof GroveIndexError, String(e));
    assert.equal(e.code, code);
    return e;
  }
  assert.fail("expected a GroveIndexError");
}

async function expectReads(source: { read(h: string): Promise<unknown> }) {
  const got = (await source.read(PRESENT_HASH)) as { found: true; bytes: Uint8Array };
  assert.equal(got.found, true);
  assert.deepEqual(Buffer.from(got.bytes), PRESENT);
  assert.deepEqual(await source.read(ABSENT_HASH), { found: false, reason: "missing" });
  assert.deepEqual(await source.read(FORBIDDEN_HASH), { found: false, reason: "refused" });
}

describe("folder source", () => {
  it("reads present, missing and refused blobs", async (t) => {
    const root = await tempDir("blob-folder-");
    dirs.push(root);
    await mkdir(join(root, "sha256"));
    await writeFile(join(root, "sha256", PRESENT_HASH), PRESENT);
    await writeFile(join(root, "sha256", FORBIDDEN_HASH), "forbidden bytes");
    for (const uri of [root, `file://${root}`]) {
      const source = await openBlobSource({ uri });
      const got = await source.read(PRESENT_HASH);
      assert.ok(got.found);
      assert.deepEqual(Buffer.from(got.bytes), PRESENT);
      assert.deepEqual(await source.read(ABSENT_HASH), { found: false, reason: "missing" });
    }
    if (process.platform === "win32" || process.getuid?.() === 0) {
      t.diagnostic("refused case skipped: permissions are not enforced here");
      return;
    }
    await chmod(join(root, "sha256", FORBIDDEN_HASH), 0o000);
    assert.deepEqual(await (await openBlobSource({ uri: root })).read(FORBIDDEN_HASH), {
      found: false,
      reason: "refused",
    });
  });

  it("rejects a hash that is not 64 lowercase hex characters", async () => {
    const source = await openBlobSource({ uri: "/nowhere" });
    for (const bad of ["", "abc", PRESENT_HASH.toUpperCase(), `../${PRESENT_HASH}`]) {
      await expectCode(() => source.read(bad), "invalid_input");
    }
  });
});

describe("https source", () => {
  const base = "https://media.example.test/base/sha256/";

  it("reads by plain GET without credentials", async () => {
    const requests: { url: string; method: string; headers: Headers }[] = [];
    const fetchStub = (async (url: string | URL | Request, init?: RequestInit) => {
      const href = String(url);
      requests.push({
        url: href,
        method: init?.method ?? "GET",
        headers: new Headers(init?.headers),
      });
      if (href === `${base}${PRESENT_HASH}`) return new Response(PRESENT);
      if (href === `${base}${FORBIDDEN_HASH}`) return new Response(null, { status: 403 });
      return new Response(null, { status: 404 });
    }) as typeof fetch;
    const source = await openBlobSource(
      { uri: "https://media.example.test/base" },
      { fetch: fetchStub },
    );
    await expectReads(source);
    assert.deepEqual(
      requests.map((r) => [r.method, r.url]),
      [PRESENT_HASH, ABSENT_HASH, FORBIDDEN_HASH].map((h) => ["GET", `${base}${h}`]),
    );
    for (const r of requests) assert.equal(r.headers.get("authorization"), null);
  });

  it("refuses bytes that differ from the hash", async () => {
    const fetchStub = (async () => new Response("other bytes")) as typeof fetch;
    const source = await openBlobSource(
      { uri: "https://media.example.test/base" },
      { fetch: fetchStub },
    );
    const e = await expectCode(() => source.read(PRESENT_HASH), "hash_mismatch");
    assert.equal(e.details.sha256, PRESENT_HASH);
    assert.equal(e.details.actual, hashOf(Buffer.from("other bytes")));
  });
});

describe("s3 source", () => {
  const files = { [PRESENT_HASH]: PRESENT };

  it("reads from an AWS bucket with a region and a session token", async () => {
    const stub = await stubS3(files, FORBIDDEN_HASH, dirs);
    const source = await openBlobSource(
      {
        uri: "s3://bucket/pre/fix",
        options: { region: "eu-west-1" },
        credentialsEnv: { accessKeyId: "ID", secretAccessKey: "SECRET", sessionToken: "TOKEN" },
        env: { ID: "AKID", SECRET: "shh", TOKEN: "tok" },
      },
      { adapters: [stub.adapter] },
    );
    await expectReads(source);
    assert.deepEqual(stub.uris, ["s3://bucket/pre/fix?region=eu-west-1"]);
    assert.deepEqual(stub.credentials, [
      { kind: "key", id: "AKID", secret: "shh", sessionToken: "tok" },
    ]);
    assert.deepEqual(stub.gets, [PRESENT_HASH, ABSENT_HASH, FORBIDDEN_HASH]);
  });

  it("reads from an R2 endpoint, leaving the region to GroveStore", async () => {
    const stub = await stubS3(files, FORBIDDEN_HASH, dirs);
    const source = await openBlobSource(
      {
        uri: "s3://media",
        options: { endpoint: "https://acct.r2.cloudflarestorage.com" },
        credentialsEnv: { accessKeyId: "ID", secretAccessKey: "SECRET" },
        env: { ID: "AKID", SECRET: "shh" },
      },
      { adapters: [stub.adapter] },
    );
    await expectReads(source);
    assert.deepEqual(stub.uris, [
      "s3://media?endpoint=https%3A%2F%2Facct.r2.cloudflarestorage.com",
    ]);
    assert.deepEqual(stub.credentials, [{ kind: "key", id: "AKID", secret: "shh" }]);
    assert.deepEqual(stub.gets, [PRESENT_HASH, ABSENT_HASH, FORBIDDEN_HASH]);
  });

  it("is refused, naming the AWS SDK, when the SDK is not installed", async () => {
    const e = await expectCode(
      () =>
        openBlobSource({
          uri: "s3://bucket",
          credentialsEnv: { accessKeyId: "ID", secretAccessKey: "SECRET" },
          env: { ID: "AKID", SECRET: "shh" },
        }),
      "store_settings_invalid",
    );
    assert.match(e.message, /@aws-sdk\/client-s3/);
  });
});

describe("settings validation", () => {
  it("refuses a scheme outside file, https and s3, naming the supported ones", async () => {
    const cases = [
      { uri: "az://c" },
      {
        uri: "az://c",
        credentialsEnv: { accountName: "N", accountKey: "K" },
        env: { N: "n", K: "k" },
      },
      { uri: "gs://b" },
      { uri: "gs://b", credentialsEnv: { serviceAccountKey: "K" }, env: { K: "k" } },
      { uri: "ftp://host/x" },
    ];
    for (const settings of cases) {
      const e = await expectCode(() => openBlobSource(settings), "store_settings_invalid");
      for (const supported of ["file://", "https://", "s3://"]) {
        assert.ok(e.message.includes(supported), e.message);
      }
      assert.deepEqual(e.details.supported, ["file", "https", "s3"]);
      assert.equal(e.details.scheme, settings.uri.split(":")[0]);
    }
  });

  it("rejects missing and unset credential variables without leaking values", async () => {
    await expectCode(() => openBlobSource({ uri: "s3://b" }), "store_settings_invalid");
    const secret = "super-secret-value";
    const e = await expectCode(
      () =>
        openBlobSource({
          uri: "s3://b",
          credentialsEnv: { accessKeyId: "ID", secretAccessKey: "SECRET" },
          env: { ID: secret },
        }),
      "store_settings_invalid",
    );
    assert.equal(e.details.variable, "SECRET");
    assert.ok(!JSON.stringify([e.message, e.details, e.hint]).includes(secret));
  });

  it("refuses credentialsEnv on a folder or https source", async () => {
    const credentialsEnv = { accessKeyId: "ID", secretAccessKey: "SECRET" };
    for (const uri of ["/some/folder", "https://media.example.test"]) {
      await expectCode(() => openBlobSource({ uri, credentialsEnv }), "store_settings_invalid");
    }
  });
});
