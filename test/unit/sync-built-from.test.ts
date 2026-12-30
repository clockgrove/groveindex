import assert from "node:assert/strict";
import { it, type TestContext } from "node:test";
import { LocalIndex } from "../../src/local.ts";
import { sha256Hex } from "../../src/source.ts";
import { cleanupLast, tempDir } from "../helpers/fixture.ts";
import { CountingEmbedder } from "../helpers/source.ts";

function listed(id: string) {
  const sha256 = sha256Hex(id);
  return {
    id,
    uri: `doc://${id}`,
    version: sha256,
    fields: {},
    content: { sha256, views: [{ view: "body", kind: "text" as const, sha256, text: id }] },
  };
}

async function setup(t: TestContext) {
  const dir = await tempDir("sync-built-from");
  cleanupLast(t, dir);
  const embedder = new CountingEmbedder();
  const index = await LocalIndex.open({ dir, embedder, fields: {} });
  t.after(() => index.close());
  return { index, embedder };
}

for (const mode of ["local", "queued"]) {
  for (const change of ["removal", "addition"]) {
    it(`a partial ${mode} sync clears the old commit on ${change}`, async (t) => {
      const { index } = await setup(t);
      const jobs = mode === "queued" ? await index.jobs() : undefined;
      const old = listed("old");
      await index.sync({ head: "before", documents: [old] });
      assert.equal((await index.status()).builtFrom?.head, "before");
      const held = change === "removal" ? [] : [old, listed("added")];
      const { content: _, ...missing } = listed("missing");
      const request = { head: "after", documents: [...held, missing] };
      const result = await (jobs ?? index).sync(request);
      assert.deepEqual(result.needed, ["missing"]);
      if ("job" in result) await jobs!.wait(result.job);
      const status = await index.status();
      assert.equal(status.documents, held.length);
      assert.equal(status.builtFrom, null);
    });
  }
}

for (const resend of [true, false]) {
  it(`a ${resend ? "repeated" : "larger"} listing cannot claim a waiting or cancelled document`, async (t) => {
    const { index, embedder } = await setup(t);
    const jobs = await index.jobs();
    const release = Promise.withResolvers<void>();
    const embed = embedder.embedTexts.bind(embedder);
    embedder.embedTexts = async (texts) => {
      await release.promise;
      return embed(texts);
    };
    const a = listed("first");
    const documents = resend ? [a] : [a, listed("second")];
    try {
      const first = await jobs.sync({ head: "first", documents: [a] });
      assert.ok("job" in first);
      const next = await jobs.sync({ head: "next", documents });
      assert.equal("job" in next, !resend);
      const waiting = (await index.status()).builtFrom;
      await jobs.control(first.job, "cancel");
      release.resolve();
      if ("job" in next) await jobs.wait(next.job);
      assert.deepEqual([waiting, (await index.status()).builtFrom], [null, null]);
    } finally {
      release.resolve();
    }
    const retry = await jobs.sync({ head: "next", documents });
    assert.ok("job" in retry);
    await jobs.wait(retry.job);
    assert.equal((await index.status()).builtFrom?.head, "next");
  });
}

for (const mode of ["queued", "local"]) {
  it(`a resumed listing cannot replace a newer ${mode} sync head`, async (t) => {
    const { index } = await setup(t);
    const jobs = await index.queue();
    const alpha = listed("alpha");
    jobs.still(true);
    const first = await jobs.sync({ head: "first", documents: [alpha] });
    assert.ok("job" in first);
    await jobs.control(first.job, "pause");
    jobs.still(false);

    const next = await (mode === "queued" ? jobs : index).sync({
      head: "next",
      documents: [alpha, listed("beta")],
    });
    if ("job" in next) await jobs.wait(next.job);
    const expected = mode === "queued" ? null : "next";
    assert.equal((await index.status()).builtFrom?.head ?? null, expected);
    await jobs.control(first.job, "resume");
    await jobs.wait(first.job);
    const status = await index.status();
    assert.equal(status.documents, 2);
    assert.equal(status.builtFrom?.head ?? null, expected);
  });
}
