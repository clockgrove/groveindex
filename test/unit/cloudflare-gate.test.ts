import assert from "node:assert/strict";
import { test } from "node:test";
import { known } from "../../deploy/cloudflare/src/gate.ts";
import { createKey, createMetricsKey, createSigningKeyPair } from "../../src/keys.ts";
import { mintToken } from "../../src/token.ts";

test("only a key or token of the server passes the Cloudflare Worker", async () => {
  const [reader, other] = [
    createKey({ scope: "read", label: "" }),
    createKey({ scope: "write", label: "" }),
  ];
  const [metrics, otherMetrics] = [createMetricsKey(), createMetricsKey()];
  const [signing, revoked, stranger, ended] = [1, 2, 3, 4].map(() =>
    createSigningKeyPair({ maxTokenLifetimeS: 3600 }),
  ) as [ReturnType<typeof createSigningKeyPair>, ...ReturnType<typeof createSigningKeyPair>[]];
  const configuration = JSON.stringify({
    keys: [reader.entry],
    metricsKeys: [metrics.entry],
    signingKeys: [
      signing.entry,
      { ...revoked!.entry, revoked: true },
      { ...ended!.entry, expiresAt: Math.floor(Date.now() / 1000) - 3600 },
    ],
    tokenLifetimeCeilingS: 3600,
  });
  const token = (pair: typeof signing, keyId = pair.entry.keyId) =>
    mintToken({
      privateKey: pair.secret,
      keyId,
      expiresAt: Math.floor(Date.now() / 1000) + 600,
      filter: [{ field: "title", op: "=", value: "Zürich 東京" }],
    });
  const good = await token(signing);
  const [head, claims, signature] = good.split(".") as [string, string, string];
  const later = (s: string) => s.slice(0, 5) + (s[5] === "A" ? "B" : "A") + s.slice(6);
  const passes = (given: string | null, config = configuration) => known(given, config);

  for (const secret of [reader.secret, metrics.secret, good])
    assert.equal(await passes(`Bearer ${secret}`), true);
  assert.equal(await passes(`bearer ${reader.secret}`), true);

  for (const [what, given] of Object.entries({
    nothing: null,
    "no key": "Bearer ",
    "another scheme": `Basic ${reader.secret}`,
    "another server's key": `Bearer ${other.secret}`,
    "a changed key": `Bearer ${reader.secret.slice(0, -1)}${reader.secret.endsWith("0") ? 1 : 0}`,
    "the hash of the key": `Bearer gidx_default_${reader.entry.keyId}_${reader.entry.secretHash}`,
    "a key as a metrics key": `Bearer ${reader.secret.replace("gidx_default", "gidxm")}`,
    "another metrics key": `Bearer ${otherMetrics.secret}`,
    "a stranger's token": `Bearer ${await token(stranger!)}`,
    "a stranger's token under a known id": `Bearer ${await token(stranger!, signing.entry.keyId)}`,
    "a revoked signer's token": `Bearer ${await token(revoked!)}`,
    "an ended signer's token": `Bearer ${await token(ended!)}`,
    "changed claims": `Bearer ${head}.${later(claims)}.${signature}`,
    "a changed signature": `Bearer ${head}.${claims}.${later(signature)}`,
    "no signature": `Bearer ${head}.${claims}.`,
    "no token at all": "Bearer a.b.c",
  }))
    assert.equal(await passes(given), false, what);
  assert.equal(await passes(`Bearer ${reader.secret}`, ""), false, "no configuration");

  const real = Date.now;
  try {
    Date.now = () => real() + 601_000;
    assert.equal(await passes(`Bearer ${good}`), "expired");
    assert.equal(await passes(`Bearer ${head}.${claims}.${later(signature)}`), false);
  } finally {
    Date.now = real;
  }
});
