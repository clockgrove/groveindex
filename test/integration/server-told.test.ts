import assert from "node:assert/strict";
import { test } from "node:test";
import { FOLDER_FIELDS } from "../../src/folder.ts";
import { GroveIndexError } from "../../src/errors.ts";
import { createKey } from "../../src/keys.ts";
import { LanceStore } from "../../src/lance-store.ts";
import { LocalIndex } from "../../src/local.ts";
import { ScriptedEmbedder } from "../../src/scripted.ts";
import { startServer } from "../../src/server.ts";
import { bearer, keys } from "../helpers/access.ts";
import { cleanupLast, tempDir } from "../helpers/fixture.ts";
import { until } from "../helpers/until.ts";

test("a caller is told what to do, and the log where", async (t) => {
  const dir = await tempDir("server-told");
  cleanupLast(t, dir);
  const index = await LocalIndex.open({
    dir,
    collection: "notes",
    fields: FOLDER_FIELDS,
    embedder: new ScriptedEmbedder(),
  });
  t.after(() => index.close());
  const lines: string[] = [];
  const reader = createKey({ scope: "read", label: "reader" });
  const server = await startServer({
    indexes: [index],
    keys: [...keys, reader.entry],
    log: (line) => lines.push(line),
  });
  t.after(() => server.close());
  const ask = async (op: string, key: string) => {
    const answer = await fetch(`${server.url}/v1/collections/notes/${op}`, {
      method: "POST",
      headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
      body: "{}",
    });
    return { status: answer.status, text: await answer.text() };
  };

  const { status } = index;
  for (const code of ["disk_full", "store_corrupt"]) {
    index.status = async () => {
      throw new GroveIndexError(code, `The index has a fault: ${dir}`, {
        details: { path: dir, freeBytes: 1 },
      });
    };
    lines.length = 0;
    const { text } = await ask("status", bearer);
    assert.deepEqual(JSON.parse(text).error, {
      code,
      message: "The index has a fault.",
      details: { freeBytes: 1 },
    });
    assert.ok(lines.some((line) => line.includes(JSON.stringify(dir))));
  }

  const said = "The bucket's own words";
  const error = { code: "unavailable", message: said };
  index.status = async (options) => ({
    ...(await status.call(index, options)),
    copy: { writer: true, lacking: 0, publishing: false, error },
    backup: { error },
  });
  assert.equal((await ask("status", bearer)).text.split(said).length, 3);
  const read = await ask("status", reader.secret);
  assert.equal(read.status, 200);
  assert.ok(!read.text.includes(said));
  assert.equal(JSON.parse(read.text).copy.error.code, "unavailable");
});

/** Embeds a text with "gated" in it once `open` is resolved. */
class Gated extends ScriptedEmbedder {
  readonly reached = Promise.withResolvers<void>();
  readonly open = Promise.withResolvers<void>();
  override async embedTexts(texts: string[]) {
    if (texts.some((text) => text.includes("gated"))) {
      this.reached.resolve();
      await this.open.promise;
    }
    return super.embedTexts(texts);
  }
}

test("a job that waits for room does not say where the index is", async (t) => {
  const dir = await tempDir("server-told-job");
  cleanupLast(t, dir);
  let free = 2 ** 30;
  const embedder = new Gated();
  const store = await LanceStore.open(dir, {
    embedders: [embedder],
    fields: {},
    freeBytes: async () => free,
  });
  const index = await LocalIndex.open({ store, embedder, fields: {}, dir });
  t.after(() => index.close());
  await index.put({ id: "a", markdown: "a lantern" });
  const jobs = await index.jobs();
  const { job } = await jobs.submit({ documents: [{ id: "b", markdown: "a gated note" }] });
  await embedder.reached.promise;
  free = 4096;
  embedder.open.resolve();
  const blocked = async () => (await jobs.status(job))?.blocked;
  await until(async () => (await blocked()) !== undefined);
  const { code, message } = (await blocked())!;
  assert.deepEqual([code, message], ["disk_full", "The disk of the index folder is almost full."]);
});
