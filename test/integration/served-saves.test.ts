import assert from "node:assert/strict";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { GroveIndexClient, waitForJob } from "../../src/client.ts";
import { lock } from "../../src/ledger-lock.ts";
import { LocalIndex } from "../../src/local.ts";
import { ScriptedEmbedder } from "../../src/scripted.ts";
import { startServer } from "../../src/server.ts";
import { bearer, keys } from "../helpers/access.ts";
import { cleanup, tempDir } from "../helpers/fixture.ts";

const timeout = 300_000;
const note = (id: string) => ({ id, markdown: `${id} is a note about a lantern` });

/** An embedder whose call for a text with `held` in it waits until the test lets it go. */
class Held extends ScriptedEmbedder {
  readonly began = Promise.withResolvers<void>();
  readonly go = Promise.withResolvers<void>();
  override async embedTexts(texts: string[]): Promise<Float32Array[]> {
    if (texts.some((text) => text.includes("held"))) {
      this.began.resolve();
      await this.go.promise;
    }
    return super.embedTexts(texts);
  }
}

/** A server in this process on a folder of its own. */
async function served(t: TestContext, embedder = new ScriptedEmbedder()) {
  const dir = await tempDir("served-saves");
  const local = await LocalIndex.open({ dir, embedder, fields: { size: "number" } });
  const server = await startServer({ indexes: [local], keys, host: "127.0.0.1", log: () => {} });
  t.after(async () => {
    await server.close();
    await local.close();
    await cleanup(dir);
  });
  const client = new GroveIndexClient({ url: server.url, key: bearer, retries: 0 });
  return { dir, client };
}

test("saves that a server gets at once share commits, and two of one document end in the order they were answered", {
  timeout,
}, async (t) => {
  const { dir, client } = await served(t);
  await client.put(note("first"));
  const table = (await readdir(dir)).find((name) => name.startsWith("documents_"))!;
  const commits = async () => (await readdir(join(dir, table, "_versions"))).length;
  const before = await commits();

  const ids = Array.from({ length: 100 }, (_, i) => `at-once-${i}`);
  const again = async () => {
    for (let size = 1; size <= 3; size++) await client.put({ ...note("again"), fields: { size } });
  };
  const [, ...answers] = await Promise.all([again(), ...ids.map((id) => client.put(note(id)))]);
  assert.deepEqual(
    answers.map((answer) => "writtenIds" in answer && answer.writtenIds),
    ids.map((id) => [id]),
  );
  const made = (await commits()) - before;
  assert.ok(made < 50, `${made} commits for 103 saves`);
  assert.equal((await client.status()).documents, 102);
  assert.equal((await client.get({ id: "again" }))?.fields.size, 3);
});

test("a removal, a patch and a job do not wait for the model call of another caller's save", {
  timeout,
}, async (t) => {
  const embedder = new Held();
  // Let go before the server closes, which waits for the save.
  t.after(() => embedder.go.resolve());
  const { client } = await served(t, embedder);
  await client.put([note("stays"), note("goes")]);

  let answered = false;
  const slow = client.put({ id: "slow", markdown: "held by its model" }).then((answer) => {
    answered = true;
    return answer;
  });
  await embedder.began.promise;
  assert.equal((await client.remove(["goes"])).removed, 1);
  assert.equal((await client.patch(["stays"], { size: 1 })).patched, 1);
  const { job } = await client.submit({ documents: [note("of a job")] });
  assert.equal((await waitForJob(client, job)).outcome, "committed");
  assert.equal(answered, false);

  embedder.go.resolve();
  assert.deepEqual(await slow.then((answer) => "writtenIds" in answer && answer.writtenIds), [
    "slow",
  ]);
  const { documents } = await client.list({ limit: 10 });
  assert.deepEqual(documents.map(({ id }) => id).sort(), ["of a job", "slow", "stays"]);
});

test("two jobs submitted before a direct save finish while its model call waits", {
  timeout,
}, async (t) => {
  const embedder = new Held();
  t.after(() => embedder.go.resolve());
  const { dir, client } = await served(t, embedder);
  // Keep both jobs queued until the direct save reaches the model.
  const prepare = await lock(dir, "prepare");
  let released = false;
  try {
    const first = await client.submit({ documents: [note("first")] });
    const second = await client.submit({ documents: [note("second")] });
    const slow = client.put(note("held"));
    await embedder.began.promise;
    prepare.release();
    released = true;

    const signal = AbortSignal.timeout(15_000);
    for (const { job } of [first, second])
      assert.equal((await waitForJob(client, job, { signal })).outcome, "committed");
    embedder.go.resolve();
    const answer = await slow;
    assert.deepEqual("writtenIds" in answer && answer.writtenIds, ["held"]);
  } finally {
    if (!released) prepare.release();
  }
});
