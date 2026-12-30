import assert from "node:assert/strict";
import { readdir } from "node:fs/promises";
import { type TestContext, test } from "node:test";
import { tryLock } from "../../src/ledger-lock.ts";
import { openIndex } from "../../src/open-index.ts";
import { ScriptedEmbedder } from "../../src/scripted.ts";
import { sha256Hex } from "../../src/source.ts";
import { noBucket, throughBucket } from "../helpers/bucket.ts";
import { cleanup, tempDir } from "../helpers/fixture.ts";

const note = (id: string) => ({ id, markdown: `${id} is a note about a lantern` });

async function opened(t: TestContext, copied: boolean) {
  const s3 = copied ? await throughBucket(t) : undefined;
  const dir = await tempDir("close");
  t.after(() => cleanup(dir));
  const embedder = new ScriptedEmbedder();
  const open = () =>
    openIndex({
      backend: "local",
      dir,
      store: {
        dir,
        ...(s3 && {
          copy: {
            uri: `${s3.root}/copy`,
            options: { endpoint: s3.endpoint },
            credentialsEnv: { accessKeyId: "KEY", secretAccessKey: "SECRET" },
            env: { KEY: s3.credentials.accessKeyId, SECRET: s3.credentials.secretAccessKey },
          },
        }),
      },
      embedder,
      fields: {},
    });
  return { dir, embedder, open };
}

/** SQLite keeps these beside a file only while a program has it open. */
const beside = async (dir: string) =>
  (await readdir(dir)).filter((name) => /-(wal|shm|journal)$/.test(name));

for (const copied of [false, true])
  test(`a close ends the calls in progress${copied ? " of a folder with a copy" : ""}, and leaves no file open`, {
    skip: copied && noBucket,
  }, async (t) => {
    const { dir, embedder, open } = await opened(t, copied);
    const index = await open();
    await index.put(note("before"));
    const again = async () => {
      const index = await open();
      const { documents } = await index.list();
      await index.close();
      return documents.map(({ id }) => id).sort();
    };
    // A model that never answers.
    const asked = Promise.withResolvers<void>();
    embedder.embedTexts = () => {
      asked.resolve();
      return new Promise(() => {});
    };
    const text = "a third note about a lantern";
    const views = [{ kind: "text" as const, view: "main", sha256: sha256Hex(text), text }];
    const third = { sha256: "third", views };
    const calls = [
      index.put(note("first")),
      index.put(note("second")),
      index.find({ words: "lantern" }),
      index.sync({
        origin: "notes",
        documents: [{ id: "third", uri: "doc:third", version: "1", content: third }],
      }),
    ];
    const ends = calls.map((call) => assert.rejects(call, { code: "unavailable" }));
    await asked.promise;
    let answered = 0;
    for (const end of ends) void end.then(() => answered++);
    const closed = index.close();
    assert.equal(index.close(), closed);
    await assert.rejects(index.put(note("late")), { code: "unavailable" });
    await closed;
    assert.equal(answered, calls.length, "every call was answered before the close was");
    assert.deepEqual(await beside(dir), []);
    await Promise.all(ends);

    // What a call was refused for is not made later either.
    assert.deepEqual(await again(), ["before"]);
    assert.deepEqual(await beside(dir), []);
  });

test("a close waits for no other program and not for the call it comes from", async (t) => {
  const { dir, embedder, open } = await opened(t, false);
  const index = await open();
  await index.put(note("before"));
  const other = tryLock(dir, "step")!;
  const waiting = assert.rejects(index.put(note("after")), { code: "unavailable" });
  await index.close();
  await waiting;
  other.release();

  const next = await open();
  embedder.embedTexts = async () => {
    await next.close();
    return [];
  };
  await assert.rejects(next.find({ words: "lantern" }), { code: "unavailable" });
});
