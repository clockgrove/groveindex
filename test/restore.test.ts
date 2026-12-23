import assert from "node:assert/strict";
import { cp, rm } from "node:fs/promises";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import {
  CopyObjectCommand,
  DeleteObjectCommand,
  ListObjectsV2Command,
  S3Client,
} from "@aws-sdk/client-s3";
import { openIndex } from "../src/open-index.ts";
import { withServerHttp } from "../src/open-store.ts";
import { ScriptedEmbedder } from "../src/scripted.ts";
import type { LocalIndex, LocalIndexOptions } from "../src/local.ts";
import { startConditionalS3 } from "./helpers/conditional-s3.ts";
import { cleanup, tempDir } from "./helpers/fixture.ts";

/** A store, with the steps of docs/operations.md: copy it to a new place, or put a copy back. */
async function place(t: TestContext, kind: "folder" | "bucket") {
  const root = await tempDir("restore");
  t.after(() => cleanup(root));
  if (kind === "folder") {
    const at = (name: string) => join(root, name);
    return {
      dir: root,
      store: { dir: at("live") } as LocalIndexOptions["store"],
      async copy(from: string, to: string) {
        await rm(at(to), { recursive: true, force: true });
        await cp(at(from), at(to), { recursive: true });
      },
    };
  }
  const { bucket: Bucket, endpoint, region, credentials } = await startConditionalS3(t);
  const client = new S3Client({ endpoint, region, credentials, forcePathStyle: true });
  t.after(() => client.destroy());
  const keys = async (Prefix: string) => {
    const found: string[] = [];
    let ContinuationToken: string | undefined;
    do {
      const page = await client.send(
        new ListObjectsV2Command({ Bucket, Prefix, ContinuationToken }),
      );
      found.push(...(page.Contents ?? []).map(({ Key }) => Key!));
      ContinuationToken = page.NextContinuationToken;
    } while (ContinuationToken);
    return found;
  };
  return {
    dir: root,
    store: withServerHttp({
      uri: `s3://${Bucket}/live`,
      options: { endpoint, region },
      env: { KEY: credentials.accessKeyId, SECRET: credentials.secretAccessKey },
      credentialsEnv: { accessKeyId: "KEY", secretAccessKey: "SECRET" },
    }) as LocalIndexOptions["store"],
    async copy(from: string, to: string) {
      for (const Key of await keys(`${to}/`))
        await client.send(new DeleteObjectCommand({ Bucket, Key }));
      for (const key of await keys(`${from}/`))
        await client.send(
          new CopyObjectCommand({
            Bucket,
            CopySource: `${Bucket}/${key}`,
            Key: to + key.slice(from.length),
          }),
        );
    },
  };
}

for (const kind of ["folder", "bucket"] as const) {
  test(`a restored copy of a ${kind} has the documents as they were copied`, {
    timeout: 180_000,
  }, async (t) => {
    const { dir, store, copy } = await place(t, kind);
    const open = async () =>
      (await openIndex({
        backend: "local",
        dir,
        store,
        fields: { title: "string" },
        embedder: new ScriptedEmbedder(),
      })) as LocalIndex;
    // As a server does when it stops.
    const stop = async (index: LocalIndex) => {
      await index.leasedStore?.releaseLease();
      await index.close();
    };
    const documents = async (index: LocalIndex) =>
      (await index.list()).documents.map((d) => [d.id, d.fields.title]).sort();

    const first = await open();
    await first.put([
      { id: "kept", markdown: "The kiln was relit.", fields: { title: "Before" } },
      { id: "gone", markdown: "A lantern by the gate." },
    ]);
    const { job } = await first.submit({ documents: { id: "sent", markdown: "A deep well." } });
    await (await first.jobs()).wait(job);
    const copied = await documents(first);
    await stop(first);
    await copy("live", "copy");

    const second = await open();
    await second.put({ id: "kept", markdown: "The kiln is cold.", fields: { title: "After" } });
    await second.put({ id: "later", markdown: "A new roof." });
    await second.remove("gone");
    await second.finishRemoval({ now: true });
    await stop(second);
    await copy("copy", "live");

    const restored = await open();
    t.after(() => restored.close());
    assert.deepEqual(await documents(restored), copied);
    assert.equal((await restored.find({ words: "relit", mode: "keyword" })).hits[0]?.id, "kept");
    assert.equal((await restored.find({ words: "deep well" })).hits[0]?.id, "sent");
    assert.deepEqual((await restored.find({ words: "roof", mode: "keyword" })).hits, []);
    // It takes writes, and what was removed after the copy can be removed again.
    await restored.put({ id: "later", markdown: "A new roof." });
    assert.equal((await restored.remove("gone")).removed, 1);
    assert.deepEqual(await restored.finishRemoval({ now: true }), { complete: true });
    assert.equal((await restored.status()).documents, 3);
  });
}
