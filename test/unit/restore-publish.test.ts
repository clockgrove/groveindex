import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import type { PutObjectCommandInput } from "@aws-sdk/client-s3";
import { restore } from "../../src/bucket-copy.ts";
import { FOLDER_FORMAT_VERSION } from "../../src/index-format.ts";
import type { LocalIndex } from "../../src/local.ts";
import { openIndex } from "../../src/open-index.ts";
import { ScriptedEmbedder } from "../../src/scripted.ts";
import { noBucket, realBucket } from "../helpers/bucket.ts";
import { cleanupLast, tempDir } from "../helpers/fixture.ts";

const options = { skip: noBucket, timeout: 180_000 };
const ids = async (index: LocalIndex) => (await index.list()).documents.map((d) => d.id).sort();

async function restoring(t: TestContext, mode: "once" | "persistent" | "lost reply") {
  const s3 = realBucket(t);
  const at = (name: string) => ({
    uri: `${s3.root}/${name}`,
    options: { endpoint: s3.endpoint },
    credentialsEnv: { accessKeyId: "KEY", secretAccessKey: "SECRET" },
    env: { KEY: s3.credentials.accessKeyId, SECRET: s3.credentials.secretAccessKey },
  });
  const settings = { ...at("copy"), backup: at("backup") };
  const open = async (dir: string, readOnly: boolean) => {
    const index = (await openIndex({
      backend: "local",
      dir,
      store: { dir, ...(!readOnly && { copy: settings }) },
      readOnly,
      fields: {},
      embedder: new ScriptedEmbedder(),
    })) as LocalIndex;
    t.after(() => index.close());
    return index;
  };
  const dir = await tempDir("restore-publish");
  cleanupLast(t, dir);
  const index = await open(dir, false);
  await index.put({ id: "first", markdown: "in the snapshot" });
  const store = index.lanceStore!;
  const copy = store.copy!;
  const snapshot = await (await copy.backups!.take()).done;
  await index.put({ id: "later", markdown: "after the snapshot" });

  // Fail the whole SDK call, outside its own retries. Only the restore writes
  // this record, so the pre-restore snapshot and recovery can publish normally.
  const bucket = copy["bucket"];
  const failure = new Error("restore publish interrupted");
  let attempts = 0;
  let loseRead = false;
  let failedRead = false;
  bucket.client.middlewareStack.add(
    (next, context) => async (args) => {
      const { Key, Body } = args.input as PutObjectCommandInput;
      if (
        loseRead &&
        context.commandName === "GetObjectCommand" &&
        Key === bucket.target("current").Key
      ) {
        loseRead = false;
        failedRead = true;
        throw failure;
      }
      if (
        context.commandName === "PutObjectCommand" &&
        Key === bucket.target("current").Key &&
        typeof Body === "string" &&
        JSON.parse(Body).restored?.snapshot === snapshot.id
      ) {
        attempts++;
        if (mode === "persistent" || attempts === 1) {
          if (mode === "lost reply") {
            await next(args);
            loseRead = true;
          }
          throw failure;
        }
      }
      return next(args);
    },
    { step: "initialize" },
  );
  const { ended } = await copy.restore(store, snapshot.id);
  const published = async () => {
    const to = await tempDir("published");
    cleanupLast(t, to);
    await restore(bucket, to, { format: FOLDER_FORMAT_VERSION });
    return ids(await open(to, true));
  };
  return {
    index,
    ended,
    published,
    failure,
    attempts: () => attempts,
    failedRead: () => failedRead,
    reopen: () => open(dir, false),
  };
}

test("restore publishes after one failed request", options, async (t) => {
  const run = await restoring(t, "once");
  await run.ended;
  assert.equal(run.attempts(), 2);
  assert.deepEqual(await run.published(), ["first"]);
});

test("restore survives a lost publish reply and failed read across restart", options, async (t) => {
  const run = await restoring(t, "lost reply");
  await run.ended;
  assert.ok(run.failedRead());
  await run.index.close();
  const reopened = await run.reopen();
  assert.deepEqual(await ids(reopened), ["first"]);
  await reopened.put({ id: "new", markdown: "after restart" });
  assert.deepEqual(await ids(reopened), ["first", "new"]);
});

test("persistent failure of restore publish leaves the index unchanged", options, async (t) => {
  const run = await restoring(t, "persistent");
  await assert.rejects(run.ended, (error) => error === run.failure);
  assert.deepEqual(await ids(run.index), ["first", "later"]);
  assert.deepEqual(await run.published(), ["first", "later"]);
});
