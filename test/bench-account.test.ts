import assert from "node:assert/strict";
import { test } from "node:test";
import { BUCKET, prepare } from "../bench/container/account.ts";

const EMBED = "POST /accounts/acct/ai/run/@cf/qwen/qwen3-embedding-0.6b";
const env = {
  CLOUDFLARE_API_TOKEN: "abc",
  CLOUDFLARE_ACCOUNT_ID: "acct",
  CLOUDFLARE_GATEWAY_ID: "gate",
};

/** Answers `<method> <path>` with a status and a result; anything else is a 403. */
function cloudflare(answers: Record<string, [number, object?]>) {
  const calls: string[] = [];
  const fetcher = async (url: string | URL | Request, init?: RequestInit) => {
    const call = `${init?.method} ${new URL(String(url)).pathname.replace("/client/v4", "")}`;
    calls.push(call);
    const [status, result] = answers[call] ?? [403];
    return Response.json({ result: result ?? null }, { status });
  };
  return { calls, fetcher: fetcher as typeof fetch };
}

test("the bench creates its bucket once and derives the S3 keys from the token", async () => {
  const user = cloudflare({
    "GET /user/tokens/verify": [200, { id: "token-id" }],
    [`GET /accounts/acct/r2/buckets/${BUCKET}`]: [404],
    "POST /accounts/acct/r2/buckets": [200, {}],
    [EMBED]: [200, {}],
  });
  assert.deepEqual(await prepare(env, user.fetcher), {
    BENCH_REMOTE_BUCKET: BUCKET,
    BENCH_REMOTE_ENDPOINT: "https://acct.r2.cloudflarestorage.com",
    BENCH_REMOTE_REGION: "auto",
    AWS_ACCESS_KEY_ID: "token-id",
    AWS_SECRET_ACCESS_KEY: "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
  });
  assert.ok(user.calls.includes("POST /accounts/acct/r2/buckets"));

  const owned = cloudflare({
    "GET /accounts/acct/tokens/verify": [200, { id: "account-token" }],
    [`GET /accounts/acct/r2/buckets/${BUCKET}`]: [200, {}],
    [EMBED]: [200, {}],
  });
  assert.equal((await prepare(env, owned.fetcher)).AWS_ACCESS_KEY_ID, "account-token");
  assert.ok(!owned.calls.includes("POST /accounts/acct/r2/buckets"));
});

test("the bench stops at once on a missing secret, a refused token, or no access to R2 or the gateway", async () => {
  const none = cloudflare({});
  await assert.rejects(
    prepare({ ...env, CLOUDFLARE_GATEWAY_ID: "" }, none.fetcher),
    /BENCH_CLOUDFLARE_GATEWAY_ID/,
  );
  assert.deepEqual(none.calls, []);
  await assert.rejects(prepare(env, none.fetcher), /does not accept/);
  const verified = cloudflare({ "GET /user/tokens/verify": [200, { id: "t" }] });
  await assert.rejects(prepare(env, verified.fetcher), /needs R2 edit/);
  const stored = cloudflare({
    "GET /user/tokens/verify": [200, { id: "t" }],
    [`GET /accounts/acct/r2/buckets/${BUCKET}`]: [200, {}],
  });
  await assert.rejects(prepare(env, stored.fetcher), /AI Gateway failed with 403/);
  // The full image embeds nothing through the gateway.
  assert.equal(
    (await prepare({ ...env, IMAGES: "full" }, stored.fetcher)).BENCH_REMOTE_REGION,
    "auto",
  );
});

test("the bench asks again when the gateway wrongly wants credits, and stops after a few", async () => {
  const { fetcher } = cloudflare({
    "GET /user/tokens/verify": [200, { id: "t" }],
    [`GET /accounts/acct/r2/buckets/${BUCKET}`]: [200, {}],
    [EMBED]: [200, {}],
  });
  const refusing = (times: number) => {
    let asked = 0;
    const refused: typeof fetch = async (url, init) =>
      String(url).includes("/ai/run/") && asked++ < times
        ? Response.json({ errors: [{ code: 2021, message: "No credits" }] }, { status: 402 })
        : fetcher(url, init);
    return refused;
  };
  assert.equal((await prepare(env, refusing(2), 0)).AWS_ACCESS_KEY_ID, "t");
  await assert.rejects(prepare(env, refusing(9), 0), /402 \(2021: No credits\)/);
});
