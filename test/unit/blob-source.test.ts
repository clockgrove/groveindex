import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmod, mkdir, writeFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import {
  type AdapterContext,
  type CredentialAnswer,
  SDK_PACKAGES,
  StoreError,
  type StoreAdapter,
} from "@clockgrove/grovestore";
import {
  type BlobSourceSettings,
  openBlobSource,
  openBlobSourceOver,
} from "../../src/blob-source.ts";
import { GroveIndexError } from "../../src/errors.ts";
import { noBucket, realBucket } from "../helpers/bucket.ts";
import { cleanup, tempDir } from "../helpers/fixture.ts";

const hashOf = (b: Buffer): string => createHash("sha256").update(b).digest("hex");
const PRESENT = Buffer.from("present bytes");
const FORBIDDEN = Buffer.from("forbidden bytes");
const WRONG = Buffer.from("wrong bytes");
const PRESENT_HASH = hashOf(PRESENT);
const FORBIDDEN_HASH = hashOf(FORBIDDEN);
const WRONG_HASH = hashOf(Buffer.from("claimed bytes"));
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

async function folder(): Promise<string> {
  const root = await tempDir("blob-folder-");
  dirs.push(root);
  await mkdir(join(root, "sha256"));
  await writeFile(join(root, "sha256", PRESENT_HASH), PRESENT);
  await writeFile(join(root, "sha256", FORBIDDEN_HASH), FORBIDDEN);
  await writeFile(join(root, "sha256", WRONG_HASH), WRONG);
  return root;
}

describe("folder source", () => {
  it("reads present, missing and mismatching blobs by path and by file://", async () => {
    const root = await folder();
    for (const uri of [root, `file://${root}`]) {
      const source = await openBlobSource({ uri });
      assert.equal(source.uri, uri);
      const got = await source.read(PRESENT_HASH);
      assert.ok(got.found);
      assert.deepEqual(Buffer.from(got.bytes), PRESENT);
      assert.deepEqual(await source.read(ABSENT_HASH), { found: false, reason: "missing" });
      assert.deepEqual(await source.read(WRONG_HASH), {
        found: false,
        reason: "mismatch",
        actual: hashOf(WRONG),
      });
    }
  });

  it("refuses a blob the folder will not let it read", async (t) => {
    const root = await folder();
    if (process.platform === "win32" || process.getuid?.() === 0) {
      t.diagnostic("refused case skipped: permissions are not enforced here");
      return;
    }
    await chmod(join(root, "sha256", FORBIDDEN_HASH), 0o000);
    for (const uri of [root, `file://${root}`]) {
      assert.deepEqual(await (await openBlobSource({ uri })).read(FORBIDDEN_HASH), {
        found: false,
        reason: "refused",
      });
    }
  });

  it("rejects a hash that is not 64 lowercase hex characters", async () => {
    const source = await openBlobSource({ uri: "/nowhere" });
    for (const bad of ["", "abc", PRESENT_HASH.toUpperCase(), `../${PRESENT_HASH}`]) {
      await expectCode(() => source.read(bad), "invalid_input");
    }
  });
});

describe("https source", () => {
  it("GETs <base>/sha256/<hex> with no authorization header", async () => {
    const seen: { method: string; url: string; authorization: string | null }[] = [];
    const stubFetch = (async (input: unknown, init?: RequestInit) => {
      const url = String(input);
      seen.push({
        method: init?.method ?? "GET",
        url,
        authorization: new Headers(init?.headers).get("authorization"),
      });
      if (url.endsWith(PRESENT_HASH)) return new Response(PRESENT);
      if (url.endsWith(FORBIDDEN_HASH)) return new Response(null, { status: 403 });
      if (url.endsWith(WRONG_HASH)) return new Response(WRONG);
      return new Response(null, { status: 404 });
    }) as typeof fetch;
    const source = await openBlobSource({ uri: "https://blobs.example/base", fetch: stubFetch });
    const got = await source.read(PRESENT_HASH);
    assert.ok(got.found);
    assert.deepEqual(Buffer.from(got.bytes), PRESENT);
    assert.deepEqual(await source.read(ABSENT_HASH), { found: false, reason: "missing" });
    assert.deepEqual(await source.read(FORBIDDEN_HASH), { found: false, reason: "refused" });
    assert.deepEqual(await source.read(WRONG_HASH), {
      found: false,
      reason: "mismatch",
      actual: hashOf(WRONG),
    });
    assert.ok(seen.length >= 4);
    for (const s of seen) {
      assert.equal(s.method, "GET");
      assert.match(s.url, /^https:\/\/blobs\.example\/base\/sha256\/[0-9a-f]{64}$/);
      assert.equal(s.authorization, null);
    }
  });
});

interface S3Opened {
  url: URL;
  credential: CredentialAnswer | undefined;
}

/** A stub s3 adapter serving PRESENT and refusing FORBIDDEN; records what it was opened with. */
function s3Stub() {
  const opened: S3Opened[] = [];
  const objects = new Map<string, Buffer>([[PRESENT_HASH, PRESENT]]);
  const adapter: StoreAdapter = {
    scheme: "s3",
    async open(url: URL, context: AdapterContext) {
      const credential = await context.credential({
        accepts: ["key", "profile", "identity"],
        operations: ["get"],
      });
      opened.push({ url, credential });
      return {
        async describe() {
          return { identity: "stub", auth: "key" as const };
        },
        async get(hash: string) {
          if (hash === FORBIDDEN_HASH) throw new StoreError("forbidden", "refused");
          const bytes = objects.get(hash);
          if (bytes === undefined) throw new StoreError("not_found", "absent");
          return new Uint8Array(bytes);
        },
        async has(hash: string) {
          return objects.has(hash);
        },
      };
    },
  };
  return { opened, adapter };
}

const CREDS_ENV = { credentialsEnv: { accessKeyId: "ID", secretAccessKey: "SECRET" } };
const ENV = { ID: "AKID", SECRET: "shh" };

async function readAll(settings: BlobSourceSettings, adapter: StoreAdapter) {
  const source = await openBlobSourceOver(settings, adapter);
  const got = await source.read(PRESENT_HASH);
  assert.ok(got.found);
  assert.deepEqual(Buffer.from(got.bytes), PRESENT);
  assert.deepEqual(await source.read(ABSENT_HASH), { found: false, reason: "missing" });
  assert.deepEqual(await source.read(FORBIDDEN_HASH), { found: false, reason: "refused" });
}

describe("s3 source", () => {
  it("opens an AWS bucket with a region and the environment's key", async () => {
    const { opened, adapter } = s3Stub();
    await readAll(
      {
        uri: "s3://bucket/pfx",
        options: { region: "eu-west-1" },
        ...CREDS_ENV,
        env: { ...ENV, TOKEN: "tok" },
      },
      adapter,
    );
    assert.equal(opened.length, 1);
    const { url, credential } = opened[0] as S3Opened;
    assert.equal(url.host, "bucket");
    assert.equal(url.pathname, "/pfx");
    assert.equal(url.searchParams.get("region"), "eu-west-1");
    assert.equal(url.searchParams.has("endpoint"), false);
    assert.equal(url.searchParams.has("forcePathStyle"), false);
    assert.deepEqual(credential, { kind: "key", id: "AKID", secret: "shh" });
  });

  it("passes a session token and reaches R2 by endpoint, path style", async () => {
    const { opened, adapter } = s3Stub();
    const endpoint = "https://acct.r2.cloudflarestorage.com";
    await readAll(
      {
        uri: "s3://bucket/pfx",
        options: { endpoint, region: "auto" },
        credentialsEnv: { ...CREDS_ENV.credentialsEnv, sessionToken: "TOKEN" },
        env: { ...ENV, TOKEN: "tok" },
      },
      adapter,
    );
    const { url, credential } = opened[0] as S3Opened;
    assert.equal(url.host, "bucket");
    assert.equal(url.searchParams.get("endpoint"), endpoint);
    assert.equal(url.searchParams.get("region"), "auto");
    assert.equal(url.searchParams.get("forcePathStyle"), "true");
    assert.deepEqual(credential, { kind: "key", id: "AKID", secret: "shh", sessionToken: "tok" });
  });

  it("opens through GroveStore's own s3 adapter, which names the SDK it needs", async (t) => {
    const hooks = registerHooks({
      resolve(specifier, context, next) {
        if (specifier === "@aws-sdk/client-s3") {
          throw Object.assign(new Error("Missing optional SDK"), { code: "ERR_MODULE_NOT_FOUND" });
        }
        return next(specifier, context);
      },
    });
    t.after(() => hooks.deregister());
    const e = await expectCode(
      () => openBlobSource({ uri: "s3://bucket", ...CREDS_ENV, env: ENV }),
      "store_settings_invalid",
    );
    assert.match(e.message, /@aws-sdk\/client-s3/);
    const packages = SDK_PACKAGES.s3.base;
    assert.deepEqual(e.details.packages, packages);
    const install = `npm install ${packages.map(({ name, version }) => `${name}@${version}`).join(" ")}`;
    assert.equal(e.details.install, install);
    assert.ok(e.message.includes(install));
  });

  it("reads the exact bytes under an S3 bucket prefix through GroveStore", {
    skip: noBucket,
  }, async (t) => {
    const { endpoint, region, root, credentials, put } = realBucket(t);
    await put(`media/sha256/${PRESENT_HASH}`, PRESENT);
    const source = await openBlobSource({
      uri: `${root}/media`,
      options: { endpoint, region },
      ...CREDS_ENV,
      env: { ID: credentials.accessKeyId, SECRET: credentials.secretAccessKey },
    });
    const got = await source.read(PRESENT_HASH);
    assert.ok(got.found);
    assert.deepEqual(Buffer.from(got.bytes), PRESENT);
  });
});

describe("settings validation", () => {
  it("refuses az:// and gs:// sources, naming the supported schemes", async () => {
    for (const uri of ["az://c", "gs://b/x"]) {
      const e = await expectCode(() => openBlobSource({ uri }), "store_settings_invalid");
      assert.match(e.message, /file/);
      assert.match(e.message, /https/);
      assert.match(e.message, /s3/);
      assert.deepEqual(e.details.supported, ["file", "https", "s3"]);
    }
  });

  it("rejects missing and unset credential variables without leaking values", async () => {
    await expectCode(() => openBlobSource({ uri: "s3://b" }), "store_settings_invalid");
    const secret = "super-secret-value";
    const e = await expectCode(
      () => openBlobSource({ uri: "s3://b", ...CREDS_ENV, env: { ID: secret } }),
      "credential_missing",
    );
    assert.equal(e.details.keyEnv, "SECRET");
    assert.ok(!JSON.stringify([e.message, e.details, e.hint]).includes(secret));
  });

  it("rejects options and credentials on a folder or https source", async () => {
    for (const uri of ["/some/folder", "file:///some/folder", "https://blobs.example/base"]) {
      for (const extra of [{ options: { region: "x" } }, CREDS_ENV]) {
        const e = await expectCode(
          () => openBlobSource({ uri, ...extra }),
          "store_settings_invalid",
        );
        assert.match(e.message, /s3/);
      }
    }
  });
});
