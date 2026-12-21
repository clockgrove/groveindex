// Hand-run with node scripts/measure-commit.ts on a local S3 emulator.
import assert from "node:assert/strict";
import { test } from "node:test";
import { connect, makeArrowTable } from "@lancedb/lancedb";
import { startS3 } from "../test/helpers/s3.ts";

test("measure individual Lance commits on loopback S3", { timeout: 120_000 }, async (t) => {
  const { endpoint, region, bucket, credentials } = await startS3(t);
  const connection = await connect(`s3://${bucket}/index`, {
    readConsistencyInterval: 0,
    storageOptions: {
      endpoint,
      region,
      allow_http: "true",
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
  await measure("delete", () => table.delete("true"));
  assert.equal(await table.countRows(), 0);
  assert.equal(await table.version(), 3);
  t.diagnostic(`Longest single-table commit for ${count} documents: ${maximum} ms`);
});
