import assert from "node:assert/strict";
import { test } from "node:test";
import { connect } from "@lancedb/lancedb";
import { startConditionalS3 } from "./helpers/conditional-s3.ts";

test("Lance retries a competing S3 manifest commit for compatible appends", {
  timeout: 30_000,
}, async (t) => {
  const { endpoint, region, bucket, credentials, puts, collide } = await startConditionalS3(t);
  const open = () =>
    connect(`s3://${bucket}/index`, {
      readConsistencyInterval: 0,
      storageOptions: {
        endpoint,
        region,
        allow_http: "true",
        aws_access_key_id: credentials.accessKeyId,
        aws_secret_access_key: credentials.secretAccessKey,
      },
    });
  const first = await open();
  const second = await open();
  const left = await first.createTable("documents", [{ id: "seed" }]);
  const right = await second.openTable("documents");
  t.after(() => {
    left.close();
    right.close();
    first.close();
    second.close();
  });
  assert.deepEqual(await Promise.all([left.version(), right.version()]), [1, 1]);

  const manifest = (key: string) => key.endsWith(".manifest");
  puts.length = 0;
  collide(manifest);
  const results = await Promise.all([left.add([{ id: "a" }]), right.add([{ id: "b" }])]);
  const commits = puts.filter(({ key }) => manifest(key));
  assert.deepEqual(
    commits.map(({ ifNoneMatch, status }) => [ifNoneMatch, status]),
    [
      ["*", 200],
      ["*", 412],
      ["*", 200],
    ],
  );
  assert.equal(commits[0]!.key, commits[1]!.key);
  assert.notEqual(commits[1]!.key, commits[2]!.key);
  assert.deepEqual(results.map((result) => result.version).sort(), [2, 3]);
  assert.equal(await right.version(), 3);
  const rows = await right.query().toArray();
  assert.deepEqual(rows.map((row) => row.id).sort(), ["a", "b", "seed"]);
});
