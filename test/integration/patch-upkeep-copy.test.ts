import { test } from "node:test";
import { noBucket, realBucket } from "../helpers/bucket.ts";
import { patchDuringMerge } from "../helpers/patch-upkeep.ts";

test("patches confirmed in a bucket and a search share the documents table with a bounded background merge", {
  skip: noBucket,
  timeout: 300_000,
}, async (t) => {
  const s3 = realBucket(t);
  await patchDuringMerge(t, {
    uri: `${s3.root}/copy`,
    options: { endpoint: s3.endpoint, region: s3.region },
    credentialsEnv: { accessKeyId: "ID", secretAccessKey: "KEY" },
    env: { ID: s3.credentials.accessKeyId, KEY: s3.credentials.secretAccessKey },
    savedInCopy: true,
  });
});
