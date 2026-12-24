import assert from "node:assert/strict";
import { readdir } from "node:fs/promises";
import { type TestContext, test } from "node:test";
import type { GroveIndexError } from "../src/errors.ts";
import { openIndex } from "../src/open-index.ts";
import { ScriptedEmbedder } from "../src/scripted.ts";
import { startConditionalS3 } from "./helpers/conditional-s3.ts";
import { cleanup, tempDir } from "./helpers/fixture.ts";

const note = (id: string) => ({ id, markdown: `${id} is a note about a lantern` });

async function opened(t: TestContext, copied: boolean) {
  const s3 = copied ? await startConditionalS3(t) : undefined;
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
            uri: `s3://${s3.bucket}/copy`,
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
  test(`a close waits for the calls in progress${copied ? " of a folder with a copy" : ""}, and leaves no file open`, async (t) => {
    const { dir, embedder, open } = await opened(t, copied);
    const index = await open();
    const embedding = Promise.withResolvers<void>();
    const go = Promise.withResolvers<void>();
    const embed = embedder.embedTexts.bind(embedder);
    embedder.embedTexts = async (...args) => {
      embedding.resolve();
      await go.promise;
      return embed(...args);
    };
    const answers: string[] = [];
    const put = (id: string) =>
      index.put(note(id)).then(
        () => answers.push(id),
        (error: GroveIndexError) => answers.push(`${id} ${error.code}`),
      );
    const first = put("first");
    await embedding.promise;
    // One that has only begun when the index is closed.
    const second = put("second");
    const closed = (async () => {
      await index.close();
      assert.equal(answers.length, 2, "both calls were answered before the close was");
      assert.deepEqual(await beside(dir), []);
    })();
    await assert.rejects(index.put(note("late")), { code: "unavailable" });
    go.resolve();
    await Promise.all([closed, first, second]);
    assert.ok(answers.includes("first"), `${answers}`);

    // What a call was refused for is not there later, and what it answered is.
    const again = await open();
    const { documents } = await again.list();
    await again.close();
    assert.deepEqual(
      documents.map(({ id }) => id).sort(),
      answers.filter((a) => !a.includes(" ")).sort(),
    );
    assert.deepEqual(await beside(dir), []);
  });
