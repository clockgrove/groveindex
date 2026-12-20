import assert from "node:assert/strict";
import { createHash, createHmac, createVerify, generateKeyPairSync } from "node:crypto";
import { chmod, mkdir, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { type BlobSourceSettings, blobKey, openBlobSource, signS3Get } from "../src/blob-source.ts";
import { GroveIndexError } from "../src/errors.ts";
import { cleanup, tempDir } from "./helpers/fixture.ts";

const hashOf = (b: Buffer): string => createHash("sha256").update(b).digest("hex");
const PRESENT = Buffer.from("present bytes");
const FORBIDDEN = Buffer.from("forbidden bytes");
const PRESENT_HASH = hashOf(PRESENT);
const FORBIDDEN_HASH = hashOf(FORBIDDEN);
const ABSENT_HASH = hashOf(Buffer.from("absent"));
const NOW = new Date("2026-01-02T03:04:05Z");

const dirs: string[] = [];
const servers: Server[] = [];
after(async () => {
  await cleanup(...dirs);
  await Promise.all(servers.map((s) => new Promise((r) => s.close(r))));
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

interface Seen {
  method: string;
  path: string;
}

/** A stub that serves objects under `prefix`, checking every request with `auth`. */
async function stub(
  prefix: string,
  auth: (req: IncomingMessage, url: URL) => boolean,
  extra?: (req: IncomingMessage, res: ServerResponse, url: URL, body: string) => boolean,
) {
  const seen: Seen[] = [];
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://stub");
    let body = "";
    for await (const chunk of req) body += chunk;
    if (extra?.(req, res, url, body)) return;
    seen.push({ method: req.method ?? "", path: url.pathname + url.search });
    const reply = (status: number, data?: Buffer) => {
      res.statusCode = status;
      res.end(data);
    };
    if (!auth(req, url)) return reply(401);
    const key = decodeURIComponent(url.pathname);
    if (key === `${prefix}${blobKey(PRESENT_HASH)}`) return reply(200, PRESENT);
    if (key === `${prefix}${blobKey(FORBIDDEN_HASH)}`) return reply(403);
    reply(404);
  });
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as { port: number }).port;
  return { seen, base: `http://127.0.0.1:${port}` };
}

async function exercise(
  settings: BlobSourceSettings,
  seen: Seen[],
  expectedDir: string,
  fetchImpl?: typeof fetch,
) {
  const source = openBlobSource(settings, { now: () => NOW, fetch: fetchImpl });
  const got = await source.read(PRESENT_HASH);
  assert.ok(got.found);
  assert.deepEqual(Buffer.from(got.bytes), PRESENT);
  assert.deepEqual(await source.read(ABSENT_HASH), { found: false, reason: "missing" });
  assert.deepEqual(await source.read(FORBIDDEN_HASH), { found: false, reason: "refused" });
  assert.equal(seen.length, 3);
  for (const s of seen) {
    assert.equal(s.method, "GET");
    assert.match(s.path, new RegExp(`^${expectedDir}sha256/[0-9a-f]{64}$`));
  }
}

describe("folder source", () => {
  it("reads present, missing and refused blobs", async (t) => {
    const root = await tempDir("blob-folder-");
    dirs.push(root);
    await mkdir(join(root, "sha256"));
    await writeFile(join(root, "sha256", PRESENT_HASH), PRESENT);
    await writeFile(join(root, "sha256", FORBIDDEN_HASH), FORBIDDEN);
    for (const uri of [root, `file://${root}`]) {
      const source = openBlobSource({ uri });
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
    assert.deepEqual(await openBlobSource({ uri: root }).read(FORBIDDEN_HASH), {
      found: false,
      reason: "refused",
    });
  });

  it("rejects a hash that is not 64 lowercase hex characters", async () => {
    const source = openBlobSource({ uri: "/nowhere" });
    for (const bad of ["", "abc", PRESENT_HASH.toUpperCase(), `../${PRESENT_HASH}`]) {
      await expectCode(() => source.read(bad), "invalid_input");
    }
  });
});

describe("settings validation", () => {
  it("rejects an unknown scheme", async () => {
    await expectCode(() => openBlobSource({ uri: "ftp://host/x" }), "store_settings_invalid");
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
    await expectCode(
      () =>
        openBlobSource({
          uri: "az://c",
          credentialsEnv: { accountName: "N", accountKey: "K" },
          env: { N: "acct" },
        }),
      "store_settings_invalid",
    );
    const bad = await expectCode(
      () =>
        openBlobSource({
          uri: "gs://b",
          credentialsEnv: { serviceAccountKey: "K" },
          env: { K: secret },
        }),
      "store_settings_invalid",
    );
    assert.ok(!JSON.stringify([bad.message, bad.details]).includes(secret));
  });
});

describe("S3 signer", () => {
  it("matches the AWS documentation GET Object example", () => {
    const authorization = signS3Get({
      method: "GET",
      url: new URL("https://examplebucket.s3.amazonaws.com/test.txt"),
      headers: {
        Range: "bytes=0-9",
        "x-amz-content-sha256": "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
      },
      region: "us-east-1",
      accessKeyId: "AKIAIOSFODNN7EXAMPLE",
      secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
      now: new Date("2013-05-24T00:00:00Z"),
    });
    assert.equal(
      authorization,
      "AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request, SignedHeaders=host;range;x-amz-content-sha256;x-amz-date, Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41",
    );
  });
});

describe("S3 source", () => {
  it("reads by signed GET only", async () => {
    const creds = { ID: "AKID", SECRET: "shh", TOKEN: "tok" };
    const { seen, base } = await stub("/bucket/pre/fix/", (req, url) => {
      const expected = signS3Get({
        method: "GET",
        url: new URL(url.pathname, base),
        headers: {
          "x-amz-date": String(req.headers["x-amz-date"]),
          "x-amz-content-sha256": String(req.headers["x-amz-content-sha256"]),
          "x-amz-security-token": String(req.headers["x-amz-security-token"]),
        },
        region: "eu-west-1",
        accessKeyId: creds.ID,
        secretAccessKey: creds.SECRET,
        now: NOW,
      });
      return (
        req.headers.authorization === expected &&
        req.headers["x-amz-date"] === "20260102T030405Z" &&
        req.headers["x-amz-security-token"] === creds.TOKEN
      );
    });
    await exercise(
      {
        uri: "s3://bucket/pre/fix",
        options: { endpoint: base, region: "eu-west-1" },
        credentialsEnv: { accessKeyId: "ID", secretAccessKey: "SECRET", sessionToken: "TOKEN" },
        env: creds,
      },
      seen,
      "/bucket/pre/fix/",
    );
  });
});

describe("Azure source", () => {
  it("reads by Shared Key GET only", async () => {
    const key = Buffer.from("azure-account-key").toString("base64");
    const { seen, base } = await stub("/devstoreaccount1/box/", (req, url) => {
      // The Shared Key string-to-sign as Azure documents it for a GET with no body: the verb, the 11
      // standard headers (Content-Encoding, Content-Language, Content-Length, Content-MD5,
      // Content-Type, Date, If-Modified-Since, If-Match, If-None-Match, If-Unmodified-Since, Range),
      // here all empty, the x-ms- headers, then /<account><path>.
      const date = String(req.headers["x-ms-date"]);
      const version = String(req.headers["x-ms-version"]);
      const stringToSign = [
        "GET",
        "",
        "",
        "",
        "",
        "",
        "",
        "",
        "",
        "",
        "",
        "",
        `x-ms-date:${date}`,
        `x-ms-version:${version}`,
        `/acct${url.pathname}`,
      ].join("\n");
      const signature = createHmac("sha256", Buffer.from(key, "base64"))
        .update(stringToSign)
        .digest("base64");
      const expected = `SharedKey acct:${signature}`;
      return req.headers.authorization === expected && req.headers["x-ms-version"] !== undefined;
    });
    await exercise(
      {
        uri: "az://box",
        options: { endpoint: `${base}/devstoreaccount1` },
        credentialsEnv: { accountName: "N", accountKey: "K" },
        env: { N: "acct", K: key },
      },
      seen,
      "/devstoreaccount1/box/",
    );
  });
});

describe("GCS source", () => {
  it("reads with a bearer token from a signed JWT, and GETs only the source", async () => {
    const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const pem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    const issued = "token-issued-by-stub";
    const tokenRequests: string[] = [];
    let jwtOk = false;
    const stubBase = await stub(
      "/bkt/",
      (req) => req.headers.authorization === `Bearer ${issued}`,
      (req, res, url, body) => {
        if (url.pathname !== "/token") return false;
        tokenRequests.push(req.method ?? "");
        const form = new URLSearchParams(body);
        assert.equal(form.get("grant_type"), "urn:ietf:params:oauth:grant-type:jwt-bearer");
        const [h, c, s] = String(form.get("assertion")).split(".") as [string, string, string];
        const claims = JSON.parse(Buffer.from(c, "base64url").toString());
        jwtOk =
          createVerify("RSA-SHA256")
            .update(`${h}.${c}`)
            .verify(publicKey, Buffer.from(s, "base64url")) &&
          claims.iss === "sa@example.test" &&
          claims.scope === "https://www.googleapis.com/auth/devstorage.read_only" &&
          claims.exp - claims.iat === 3600 &&
          claims.aud === `${base}/token`;
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ access_token: issued, expires_in: 3600 }));
        return true;
      },
    );
    const { seen, base } = stubBase;
    const key = JSON.stringify({
      client_email: "sa@example.test",
      private_key: pem,
      token_uri: `${base}/token`,
    });
    await exercise(
      {
        uri: "gs://bkt",
        options: { endpoint: base },
        credentialsEnv: { serviceAccountKey: "SA" },
        env: { SA: key },
      },
      seen,
      "/bkt/",
    );
    assert.ok(jwtOk, "the token request carried a valid RS256 JWT");
    assert.deepEqual(tokenRequests, ["POST"], "one token request, cached for later reads");
  });
});
