import assert from "node:assert/strict";
import { createPrivateKey } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { CompactSign, UnsecuredJWT } from "jose";
import { createSigningKeyPair, type SigningKeyEntry } from "../src/keys.ts";
import { withServerHttp } from "../src/open-store.ts";
import { ScriptedEmbedder } from "../src/scripted.ts";
import { bearer, keys } from "./helpers/access.ts";
import { startConditionalS3 } from "./helpers/conditional-s3.ts";
import { LocalIndex } from "../src/local.ts";
import { startServer } from "../src/server.ts";
import { sha256Hex } from "../src/source.ts";
import { mintToken } from "../src/token.ts";
import { cleanup, tempDir } from "./helpers/fixture.ts";
import { CountingEmbedder, FIELDS } from "./helpers/source.ts";

test("startup names the signing key with a missing or excessive lifetime", async () => {
  const { entry } = createSigningKeyPair({ maxTokenLifetimeSeconds: 120 });
  for (const [maxTokenLifetimeSeconds, tokenLifetimeCeilingSeconds] of [
    [undefined, 120],
    [121, 120],
    [120, undefined],
  ]) {
    await assert.rejects(
      startServer({
        keys: [],
        signingKeys: JSON.parse(JSON.stringify([{ ...entry, maxTokenLifetimeSeconds }])),
        tokenLifetimeCeilingSeconds,
      }),
      { code: "invalid_input", message: new RegExp(entry.keyId) },
    );
  }
});

async function fixture(t: TestContext, signingKeys: SigningKeyEntry[]) {
  const dir = await tempDir("token");
  const root = join(dir, "bytes");
  await mkdir(join(root, "sha256"), { recursive: true });
  const indexes: LocalIndex[] = [];
  t.after(async () => {
    for (const index of indexes) index.close();
    await cleanup(dir);
  });
  for (const collection of ["one", "two"]) {
    indexes.push(
      await LocalIndex.open({
        dir,
        collection,
        fields: collection === "one" ? FIELDS : {},
        embedder: new CountingEmbedder(),
      }),
    );
  }
  const server = await startServer({
    indexes,
    keys: [],
    signingKeys,
    tokenLifetimeCeilingSeconds: 180,
    clockSkewSeconds: 10,
    blobSource: { uri: root },
  });
  t.after(() => server.close());
  async function request(token: string, op: string, body: unknown = {}) {
    const global = op.startsWith("/");
    const r = await fetch(server.url + (global ? op : "/v1/indexes/one/" + op), {
      headers: { authorization: "Bearer " + token },
      ...((!global || op === "/v1/find") && { method: "POST", body: JSON.stringify(body) }),
    });
    return { status: r.status, text: await r.text() };
  }
  return { index: indexes[0]!, root, request };
}

test("HTTP token verification rejects wrong algorithms, signatures, claims and signing policies", async (t) => {
  const signer = createSigningKeyPair({
    maxTokenLifetimeSeconds: 120,
    collections: ["one", "two"],
  });
  const kid = signer.entry.keyId;
  const now = Math.floor(Date.now() / 1000);
  const { request } = await fixture(t, [
    signer.entry,
    { ...signer.entry, keyId: "revoked", revoked: true },
    { ...signer.entry, keyId: "expired", expiresAt: now - 1 },
    { ...signer.entry, keyId: "ending", expiresAt: now + 30 },
  ]);
  const claims = { tid: "default", iat: now, exp: now + 60 };
  const signed = (changes: object = {}, keyId = kid, key = signer.secret) =>
    new CompactSign(Buffer.from(JSON.stringify({ ...claims, ...changes })))
      .setProtectedHeader({ alg: "EdDSA", kid: keyId })
      .sign(createPrivateKey(key));
  async function refused(token: string, code = "unauthorized", op = "list", body = {}) {
    const result = await request(token, op, body);
    assert.equal(result.status, 401);
    assert.equal(JSON.parse(result.text).error.code, code);
  }
  assert.equal((await request(await signed({ iat: now + 5 }), "list")).status, 200);
  await refused(
    new UnsecuredJWT(claims)
      .encode()
      .replace(/^[^.]+/, Buffer.from(JSON.stringify({ alg: "none", kid })).toString("base64url")),
  );
  for (const alg of ["HS256", "HS512"]) {
    await refused(
      await new CompactSign(Buffer.from(JSON.stringify(claims)))
        .setProtectedHeader({ alg, kid })
        .sign(Buffer.from(signer.entry.publicKey)),
    );
  }
  for (const keyId of ["unknown", "revoked", "expired", "ending"])
    await refused(await signed({}, keyId));
  await refused(
    await signed({}, kid, createSigningKeyPair({ maxTokenLifetimeSeconds: 120 }).secret),
  );
  for (const change of [
    { tid: "other" },
    { iat: undefined },
    { exp: undefined },
    { iat: now + 40 },
    { exp: now + 121 },
    { exp: now + 181 },
    { exp: now },
    { col: ["one", "other"] },
    { flt: "kind=public" },
    { flt: [{ field: "absent", op: "=", value: "x" }] },
  ])
    await refused(await signed(change));
  await refused(await signed({ iat: now - 60, exp: now - 1 }, "expired"));
  await refused(await signed({ iat: now - 60, exp: now - 1 }), "token_expired");
  await refused(
    await signed({ flt: [{ field: "kind", op: "=", value: "image" }] }),
    "unauthorized",
    "/v1/find",
    { words: "image", collections: ["one", "two"] },
  );
});

test("token, signer and request filters intersect on all row routes and tokens cannot write", async (t) => {
  const limited = createSigningKeyPair({
    maxTokenLifetimeSeconds: 120,
    baseFilter: [{ field: "state", op: "=", value: "published" }],
  });
  const unrestricted = createSigningKeyPair({ maxTokenLifetimeSeconds: 120 });
  const { request, index, root } = await fixture(t, [limited.entry, unrestricted.entry]);
  const iat = Math.floor(Date.now() / 1000);
  const token = await mintToken({
    privateKey: limited.secret,
    keyId: limited.entry.keyId,
    expiresAt: iat + 100,
    collections: ["one"],
    filter: [{ field: "kind", op: "=", value: "image" }],
  });
  const all = await mintToken({
    privateKey: unrestricted.secret,
    keyId: unrestricted.entry.keyId,
    expiresAt: iat + 100,
  });
  function doc(id: string, kind: string, state: string) {
    const sha256 = sha256Hex(id);
    return {
      id,
      uri: "doc://" + id,
      version: "1",
      fields: { kind, state },
      content: {
        sha256,
        views: [{ view: "v", sha256, image: Buffer.from(id).toString("base64") }],
      },
    };
  }
  const visible = doc("visible", "image", "published");
  const hidden = doc("hidden", "audio", "published");
  const draft = doc("draft", "image", "draft");
  for (const d of [visible, hidden, draft])
    await writeFile(join(root, "sha256", d.content.sha256), d.id);
  await index.sync({ documents: [visible] });
  async function probes() {
    const sha256 = hidden.content.sha256;
    return Promise.all([
      request(token, "rank", { ids: ["visible", "hidden", "draft"] }),
      request(token, "get", { id: "hidden" }),
      request(token, "media", { sha256 }),
      ...[{ id: "hidden" }, { uri: hidden.uri }, { sha256 }].map((like) =>
        request(token, "find", { like }),
      ),
    ]);
  }
  const absent = await probes();
  await index.sync({ documents: [visible, hidden, draft] });
  assert.deepEqual(await probes(), absent);
  async function read(credential: string, op: string, body = {}) {
    const response = await request(credential, op, body);
    assert.equal(response.status, 200, response.text);
    return JSON.parse(response.text);
  }
  const ids = (docs: { id: string }[]) => docs.map((d) => d.id).sort();
  for (const credential of [token, all]) {
    const allowed = credential === token ? ["visible"] : ["draft", "hidden", "visible"];
    assert.deepEqual(ids((await read(credential, "list")).documents), allowed);
    assert.deepEqual(ids((await read(credential, "find", { words: "visible" })).hits), allowed);
    const id = allowed[0]!;
    assert.equal((await read(credential, "get", { id })).id, id);
    assert.deepEqual(await request(credential, "media", { sha256: sha256Hex(id) }), {
      status: 200,
      text: id,
    });
    for (const op of [
      "put",
      "patch",
      "remove",
      "sync",
      "status",
      "describe",
      "warm",
      "pending",
      "held-views",
      "example-vector",
      "jobs",
      "/mcp",
      "/v1/collections",
      "/v1/capabilities",
      "/v1/jobs/test",
    ])
      assert.equal((await request(credential, op)).status, 403, op);
  }
  assert.deepEqual(
    (
      await read(token, "find", {
        words: "visible",
        filter: [{ field: "kind", op: "=", value: "audio" }],
      })
    ).hits,
    [],
  );
  assert.deepEqual((await read(token, "list", { where: "state=draft" })).documents, []);
  assert.equal(
    (await request(token, "/v1/find", { words: "visible", collections: ["one", "two"] })).status,
    403,
  );
});

test("patch hides a document from a filtered token on the lease holder and the next server read", async (t) => {
  // Release the writer lease before the S3 harness shuts down.
  const close: Array<() => Promise<void>> = [];
  t.after(async () => {
    await Promise.all(close.map((stop) => stop()));
  });
  const { bucket, endpoint, region, credentials } = await startConditionalS3(t);
  const store = withServerHttp({
    uri: `s3://${bucket}/index`,
    options: { endpoint, region },
    credentialsEnv: { accessKeyId: "KEY", secretAccessKey: "SECRET" },
    env: { KEY: credentials.accessKeyId, SECRET: credentials.secretAccessKey },
  });
  const signer = createSigningKeyPair({ maxTokenLifetimeSeconds: 120 });
  async function open() {
    const dir = await tempDir("patch-token");
    const index = await LocalIndex.open({
      dir,
      store,
      collection: "one",
      fields: { state: "string" },
      embedder: new ScriptedEmbedder(),
    });
    const server = await startServer({
      indexes: [index],
      keys,
      signingKeys: [signer.entry],
      tokenLifetimeCeilingSeconds: 120,
    });
    close.push(async () => {
      await server.close();
      index.close();
      await cleanup(dir);
    });
    return async (key: string, op: string, body: unknown) => {
      const response = await fetch(server.url + "/v1/indexes/one/" + op, {
        method: "POST",
        headers: { authorization: "Bearer " + key },
        body: JSON.stringify(body),
      });
      const result = JSON.parse(await response.text());
      assert.equal(response.status, 200, JSON.stringify(result));
      return result;
    };
  }
  const holder = await open();
  const reader = await open();
  const iat = Math.floor(Date.now() / 1000);
  const token = await mintToken({
    privateKey: signer.secret,
    keyId: signer.entry.keyId,
    expiresAt: iat + 100,
    collections: ["one"],
    filter: [{ field: "state", op: "=", value: "public" }],
  });
  const id = "note";
  await holder(bearer, "put", {
    documents: { id, markdown: "a lantern", fields: { state: "public" } },
  });
  for (const request of [holder, reader])
    assert.equal((await request(token, "get", { id })).id, id);
  assert.deepEqual(await holder(bearer, "patch", { ids: id, fields: { state: "private" } }), {
    patched: 1,
  });
  for (const request of [holder, reader]) {
    assert.equal(await request(token, "get", { id }), null);
    assert.deepEqual((await request(bearer, "get", { id })).fields, { state: "private" });
  }
});
