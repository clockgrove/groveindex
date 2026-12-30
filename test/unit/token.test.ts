import assert from "node:assert/strict";
import { test } from "node:test";
import { compactVerify } from "jose";
import { createPublicKey } from "node:crypto";
import { checkAccessFields, createSigningKeyPair, credentials } from "../../src/keys.ts";
import { mintToken } from "../../src/token.ts";

test("offline JWS carries structured claims and binds access fields across requests", async () => {
  const { secret, entry } = createSigningKeyPair({
    maxTokenLifetimeS: 120,
    baseFilter: [{ field: "kind", op: "=", value: "image" }],
    collections: ["one", "two"],
    fieldTypes: { revision: "version" },
  });
  const iat = Math.floor(Date.now() / 1000);
  const claims = {
    tid: "default",
    iat,
    exp: iat + 120,
    flt: [{ field: "revision", op: ">", value: "2" }],
    sub: "opaque",
    jti: "unique",
  };
  const minted = {
    privateKey: secret,
    keyId: entry.keyId,
    expiresAt: claims.exp,
    filter: [{ field: "revision", op: ">" as const, value: "2" }],
    sub: "opaque",
    jti: "unique",
  };
  const token = await mintToken(minted);
  const { payload, protectedHeader } = await compactVerify(token, createPublicKey(entry.publicKey));
  assert.deepEqual(protectedHeader, { alg: "EdDSA", kid: entry.keyId });
  const { iat: issued, ...rest } = JSON.parse(new TextDecoder().decode(payload));
  assert.ok(issued === iat || issued === iat + 1);
  assert.deepEqual({ iat, ...rest }, claims);
  const authenticate = credentials([], [entry], 120);
  const access = await authenticate(token);
  assert.ok(access && access !== "token_expired");
  assert.deepEqual(access.collections, ["one", "two"]);
  assert.deepEqual(access.baseFilter, [...entry.baseFilter!, ...claims.flt]);
  assert.equal(access.sub, "opaque");
  checkAccessFields(access, { kind: "string", revision: "version" });
  assert.throws(() => checkAccessFields(access, { kind: "string", revision: "string" }), {
    code: "invalid_input",
  });
  const next = await authenticate(token);
  assert.ok(next && next !== "token_expired");
  assert.throws(() => checkAccessFields(next, { kind: "string", revision: "string" }), {
    code: "invalid_input",
  });
  assert.throws(() => checkAccessFields(next, { kind: "version", revision: "version" }), {
    code: "invalid_input",
  });
  const infer = credentials([], [{ ...entry, fieldTypes: undefined }], 120);
  const inferred = await infer(token);
  assert.ok(inferred && inferred !== "token_expired");
  assert.throws(() => checkAccessFields(inferred, { kind: "string", revision: "version" }), {
    code: "invalid_input",
  });
  checkAccessFields(inferred, { kind: "string", revision: "string" });
  for (const wrong of [
    { filter: "revision > 2" },
    { filter: [{ field: "revision", op: "~", value: "2" }] },
    { collections: "one" },
    { expiresAt: iat - 1 },
    { keyId: "" },
    { privateKey: "not a key" },
    { privateKey: entry.publicKey },
  ])
    await assert.rejects(mintToken({ ...minted, ...wrong } as never), { code: "invalid_input" });
});

test("a server takes a token from a clock up to a minute ahead, or as far as it is told", async (t) => {
  const { secret, entry } = createSigningKeyPair({ maxTokenLifetimeS: 120 });
  const minted = async (aheadS: number) => {
    const at = Date.now() + aheadS * 1000;
    const now = t.mock.method(Date, "now", () => at);
    try {
      return await mintToken({
        privateKey: secret,
        keyId: entry.keyId,
        expiresAt: Math.floor(at / 1000) + 120,
      });
    } finally {
      now.mock.restore();
    }
  };
  const [near, far] = [await minted(50), await minted(70)];
  const byDefault = credentials([], [entry], 120);
  assert.equal(typeof (await byDefault(near)), "object");
  assert.equal(await byDefault(far), undefined);
  assert.equal(await credentials([], [entry], 120, 0)(near), undefined);
  assert.equal(typeof (await credentials([], [entry], 120, 90)(far)), "object");
});
