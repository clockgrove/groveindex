import assert from "node:assert/strict";
import { test } from "node:test";
import { compactVerify } from "jose";
import { createPublicKey } from "node:crypto";
import { checkAccessFields, createSigningKeyPair, credentials, signToken } from "../src/keys.ts";

test("offline JWS carries structured claims and binds access fields across requests", async () => {
  const { secret, entry } = createSigningKeyPair({
    maxTokenLifetimeSeconds: 120,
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
  const token = await signToken(secret, entry.keyId, claims);
  const { payload, protectedHeader } = await compactVerify(token, createPublicKey(entry.publicKey));
  assert.deepEqual(protectedHeader, { alg: "EdDSA", kid: entry.keyId });
  assert.deepEqual(JSON.parse(new TextDecoder().decode(payload)), claims);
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
  await assert.rejects(signToken(secret, entry.keyId, { ...claims, flt: "revision > 2" }), {
    code: "invalid_input",
  });
});
