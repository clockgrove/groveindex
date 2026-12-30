import { test } from "node:test";
import type { LocalIndex } from "../../src/local.ts";
import { openIndex } from "../../src/open-index.ts";
import type { StoreSpec } from "../../src/open-store.ts";
import { ScriptedEmbedder } from "../../src/scripted.ts";
import { noBucket, throughBucket } from "../helpers/bucket.ts";
import { cleanupLast, tempDir } from "../helpers/fixture.ts";
import { mixed } from "../helpers/mixed-work.ts";

const timeout = 300_000;
const fields = { group: "string" } as const;

test("the same work leaves a whole index in the folder and in its copy", {
  timeout,
  skip: noBucket,
}, async (t) => {
  const s3 = await throughBucket(t);
  const copy = {
    uri: `${s3.root}/copy`,
    options: { endpoint: s3.endpoint },
    credentialsEnv: { accessKeyId: "KEY", secretAccessKey: "SECRET" },
    env: { KEY: s3.credentials.accessKeyId, SECRET: s3.credentials.secretAccessKey },
    savedInCopy: true,
  };
  const start = async () => {
    const dir = await tempDir("mixed-work");
    cleanupLast(t, dir);
    const store: StoreSpec = { dir, copy };
    const embedder = new ScriptedEmbedder();
    const index = (await openIndex({
      backend: "local",
      dir,
      store,
      embedder,
      fields,
    })) as LocalIndex;
    t.after(() => index.close());
    return { dir, index };
  };
  const first = await start();
  const holds = await mixed(first.index, first.index.lanceStore!, 2);
  await holds(first.index, first.dir);
  await first.index.close();
  // The disk is lost: a server on an empty one has all that was answered, from the copy.
  const next = await start();
  await holds(next.index, next.dir);
});
