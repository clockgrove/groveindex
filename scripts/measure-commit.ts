// Hand-run with node scripts/measure-commit.ts, on a local S3 emulator or, with the BENCH_REMOTE_*
// variables of bench/remote.ts, on that bucket under a fresh prefix, which it empties of its table.
import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import { connect, makeArrowTable } from "@lancedb/lancedb";
import { freshPrefix, storeSpec, targetFromEnv } from "../bench/remote.ts";
import { startS3 } from "../test/helpers/s3.ts";

const DIMENSION = 768;

async function location(t: TestContext) {
  if (!process.env.BENCH_REMOTE_BUCKET) {
    const { endpoint, region, bucket, credentials } = await startS3(t);
    return { uri: `s3://${bucket}/index`, endpoint, region, credentials };
  }
  const target = targetFromEnv(process.env);
  return {
    uri: storeSpec(target, freshPrefix()).uri,
    endpoint: target.endpoint!,
    region: target.region!,
    credentials: {
      accessKeyId: process.env.AWS_ACCESS_KEY_ID!,
      secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY!,
    },
  };
}

test("measure individual Lance commits", { timeout: 900_000 }, async (t) => {
  const { uri, endpoint, region, credentials } = await location(t);
  const connection = await connect(uri, {
    readConsistencyInterval: 0,
    storageOptions: {
      endpoint,
      region,
      allow_http: String(endpoint.startsWith("http:")),
      aws_access_key_id: credentials.accessKeyId,
      aws_secret_access_key: credentials.secretAccessKey,
    },
  });
  t.after(() => connection.close());

  let maximum = 0;
  async function measure<T>(label: string, commit: () => Promise<T>) {
    const start = performance.now();
    const result = await commit();
    const ms = Math.ceil(performance.now() - start);
    maximum = Math.max(maximum, ms);
    t.diagnostic(`${label}: ${ms} ms`);
    return result;
  }

  const count = 100_000;
  const documents = (revision: number) =>
    makeArrowTable(
      Array.from({ length: count }, (_, id) => ({
        key: String(id),
        text: `Document ${id} revision ${revision}`,
        vector: Array.from({ length: DIMENSION }, (_, i) => Math.sin(id * 31 + i + revision)),
      })),
    );
  const initial = documents(1);
  const table = await measure("create", () => connection.createTable("documents", initial));
  t.after(() => table.close());
  assert.equal(await table.countRows(), count);
  const updated = documents(2);
  await measure("merge", () =>
    table.mergeInsert("key").whenMatchedUpdateAll().whenNotMatchedInsertAll().execute(updated),
  );
  assert.equal(await table.countRows("text LIKE '% revision 2'"), count);
  await measure("compact", () => table.optimize());
  await measure("delete", () => table.delete("true"));
  assert.equal(await table.countRows(), 0);
  await connection.dropTable("documents");
  t.diagnostic(`Longest single-table commit for ${count} documents: ${maximum} ms`);
});
