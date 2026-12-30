import assert from "node:assert/strict";
import { createPublicKey } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { compactVerify } from "jose";
import { test } from "node:test";
import { main } from "../../src/cli.ts";
import { startServer } from "../../src/server.ts";
import { cleanup, tempDir } from "../helpers/fixture.ts";

async function run(...args: string[]) {
  let output = "";
  let error = "";
  const code = await main([...args, "--json"], {
    stdout: (s) => {
      output += s;
    },
    stderr: (s) => {
      error += s;
    },
  });
  assert.equal(code, 0, error);
  return JSON.parse(output);
}

test("generated CLI entries configure remote get and paged list", async (t) => {
  const key = await run("keys", "new", "--scope", "write", "--label", "indexer");
  const signing = await run("signing-keys", "new", "--max-token-lifetime", "300");
  assert.equal(key.entry.label, "indexer");
  assert.equal(signing.secret.startsWith("-----BEGIN PRIVATE KEY-----"), true);
  const dir = await tempDir("access-cli");
  const server = await startServer({
    store: { dir },
    embedder: "scripted",
    keys: [key.entry],
    signingKeys: [signing.entry],
    tokenLifetimeCeilingS: 600,
  });
  process.env.GIDX_ACCESS_CLI_TEST = key.secret;
  t.after(async () => {
    delete process.env.GIDX_ACCESS_CLI_TEST;
    await server.close();
    await cleanup(dir);
  });
  const put = await fetch(server.url + "/v1/collections/default/put", {
    method: "POST",
    headers: { authorization: `Bearer ${key.secret}` },
    body: JSON.stringify({ documents: ["a", "b"].map((id) => ({ id, markdown: "red lantern" })) }),
  });
  assert.equal(put.status, 200, await put.text());
  const flags = ["--server", server.url, "--server-key-env", "GIDX_ACCESS_CLI_TEST"];
  const first = await run(...flags, "list", "--limit", "1");
  assert.equal(first.nextOffset, 1);
  const doc = await run(...flags, "get", "a");
  assert.equal(doc.id, "a");
  assert.deepEqual(first.documents, [doc]);
  assert.equal((await run(...flags, "list", "--offset", "1")).documents[0].id, "b");
  assert.equal(await run(...flags, "get", "unknown"), null);
});

test("offline CLI signs structured read claims with the generated Ed25519 key", async (t) => {
  const dir = await tempDir("offline-token");
  t.after(() => cleanup(dir));
  const pem = join(dir, "signing.pem");
  const now = Math.floor(Date.now() / 1000);
  const baseFilter = [{ field: "state", op: "=", value: "published" }];
  const { entry, secret } = await run(
    "signing-keys",
    "new",
    "--max-token-lifetime",
    "300",
    "--collections",
    "one",
    "--collections",
    "two",
    "--base-filter",
    JSON.stringify(baseFilter),
    "--expires-at",
    String(now + 600),
  );
  const publicKey = createPublicKey(entry.publicKey);
  assert.equal(publicKey.asymmetricKeyType, "ed25519");
  assert.deepEqual(entry, {
    keyId: entry.keyId,
    tenantId: "default",
    scope: "read",
    publicKey: publicKey.export({ format: "pem", type: "spki" }),
    collections: ["one", "two"],
    baseFilter,
    fieldTypes: { state: "string" },
    expiresAt: now + 600,
    maxTokenLifetimeS: 300,
  });
  await writeFile(pem, secret, { mode: 0o600 });
  const flt = [{ field: "groupId", op: "=", value: "g7" }];
  const { token } = await run(
    "token",
    "--private-key",
    pem,
    "--key-id",
    entry.keyId,
    "--expires-at",
    String(now + 120),
    "--collections",
    "two",
    "--filter",
    JSON.stringify(flt),
    "--sub",
    "u42",
    "--jti",
    "id1",
  );
  const { protectedHeader, payload } = await compactVerify(token, publicKey, {
    algorithms: ["EdDSA"],
  });
  assert.deepEqual(protectedHeader, { alg: "EdDSA", kid: entry.keyId });
  const claims = JSON.parse(new TextDecoder().decode(payload));
  assert.ok(claims.iat >= now && claims.iat <= Math.floor(Date.now() / 1000));
  assert.deepEqual(claims, {
    tid: "default",
    col: ["two"],
    flt,
    iat: claims.iat,
    exp: now + 120,
    sub: "u42",
    jti: "id1",
  });
});

test("--collection is refused where a key or token takes --collections", async () => {
  for (const command of [
    ["keys", "new"],
    ["signing-keys", "new", "--max-token-lifetime", "300"],
    ["token", "--private-key", "none.pem", "--key-id", "k", "--expires-at", "1"],
  ]) {
    let error = "";
    const io = { stdout: () => assert.fail("printed a key"), stderr: (s: string) => (error += s) };
    assert.equal(await main([...command, "--collection", "photos"], io), 1);
    assert.match(error, /Give --collections <name>/);
  }
});
