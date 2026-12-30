import assert from "node:assert/strict";
import { it, type TestContext } from "node:test";
import type { PutResult } from "../../src/contract/documents.ts";
import type { Index } from "../../src/contract/index-interface.ts";
import type { SyncResult } from "../../src/contract/sync.ts";
import { waitForJob } from "../../src/portable.ts";
import { syncSource } from "../../src/sync-source.ts";
import { LocalIndex } from "../../src/local.ts";
import { ScriptedEmbedder } from "../../src/scripted.ts";
import { startServer } from "../../src/server.ts";
import { sha256Hex, type Source } from "../../src/source.ts";
import { DEFAULT_KEY_VARIABLE } from "../../src/wire.ts";
import { bearer, keys } from "../helpers/access.ts";
import { cleanup, tempDir } from "../helpers/fixture.ts";
import { CountingEmbedder } from "../helpers/source.ts";

process.env[DEFAULT_KEY_VARIABLE] = bearer;

async function served(t: TestContext) {
  const dir = await tempDir("api-names");
  const index = await LocalIndex.open({
    dir,
    collection: "a",
    embedder: new ScriptedEmbedder(),
    fields: {},
  });
  const server = await startServer({ indexes: [index], keys });
  t.after(async () => {
    await server.close();
    await index.close();
    await cleanup(dir);
  });
  return async (path: string, body: unknown) => {
    const response = await fetch(server.url + path, {
      method: "POST",
      headers: { authorization: `Bearer ${bearer}` },
      body: JSON.stringify(body),
    });
    return { status: response.status, json: (await response.json()) as Record<string, unknown> };
  };
}

it("answers a queued put with only its job, status 202, and a runId starts a new run", async (t) => {
  const call = await served(t);
  const documents = [{ id: "x", markdown: "red lantern" }];
  const queued = await call("/v1/collections/a/put", { documents, job: true });
  assert.equal(queued.status, 202);
  assert.deepEqual(Object.keys(queued.json), ["job"]);
  assert.equal(typeof queued.json.job, "string");

  const first = await call("/v1/collections/a/put", { documents, runId: "again" });
  const same = await call("/v1/collections/a/put", { documents, runId: "again" });
  const other = await call("/v1/collections/a/put", { documents, runId: "other" });
  assert.deepEqual([first.status, same.status, other.status], [202, 202, 202]);
  assert.equal(same.json.job, first.json.job);
  assert.notEqual(other.json.job, first.json.job);

  const old = await call("/v1/collections/a/put", { documents, requestId: "again" });
  assert.equal(old.status, 400);
  assert.equal((old.json.error as { code: string }).code, "invalid_input");
});

it("answers a direct put with writtenIds and unchangedIds", async (t) => {
  const call = await served(t);
  const documents = [{ id: "x", markdown: "red lantern" }];
  const first = await call("/v1/collections/a/put", { documents });
  assert.equal(first.status, 200);
  assert.deepEqual(first.json.writtenIds, ["x"]);
  assert.deepEqual(first.json.unchangedIds, []);
  const again = await call("/v1/collections/a/put", { documents });
  assert.deepEqual(again.json.unchangedIds, ["x"]);
  for (const answer of [first.json, again.json]) {
    assert.equal("written" in answer, false);
    assert.equal("unchanged" in answer, false);
    assert.equal("job" in answer, false);
  }
  const result: PutResult = first.json as never;
  assert.equal("job" in result, false);
});

it("answers a queued sync with exactly its job, status 202", async (t) => {
  const call = await served(t);
  const text = "red lantern";
  const sha256 = sha256Hex(text);
  const doc = { id: "lantern", uri: "doc:lantern", version: "1", fields: {} };
  const first = await call("/v1/collections/a/sync", { documents: [doc] });
  assert.equal(first.status, 200);
  assert.deepEqual(first.json.needed, ["lantern"]);
  const content = { sha256, views: [{ view: "text", kind: "text", sha256, text }] };
  const queued = await call("/v1/collections/a/sync", { documents: [{ ...doc, content }] });
  assert.equal(queued.status, 202);
  assert.deepEqual(Object.keys(queued.json), ["job"]);
});

it("answers a queued sync step that still wants content with only its job and needed, status 202", async (t) => {
  const call = await served(t);
  const text = "red lantern";
  const sha256 = sha256Hex(text);
  const content = { sha256, views: [{ view: "text", kind: "text", sha256, text }] };
  const lantern = { id: "lantern", uri: "doc:lantern", version: "1", fields: {}, content };
  const kettle = { id: "kettle", uri: "doc:kettle", version: "1", fields: {} };
  const step = await call("/v1/collections/a/sync", { documents: [lantern, kettle] });
  assert.equal(step.status, 202);
  assert.deepEqual(Object.keys(step.json).sort(), ["job", "needed"]);
  assert.deepEqual(step.json.needed, ["kettle"]);
});

it("answers media with an unknown hash as not_found, status 404", async (t) => {
  const call = await served(t);
  const missing = await call("/v1/collections/a/media", { sha256: sha256Hex("absent") });
  assert.equal(missing.status, 404);
  assert.equal((missing.json.error as { code: string }).code, "not_found");
});

it("reports a waited source sync's failed documents as a count, with their errors listed", async (t) => {
  const dir = await tempDir("api-names-sync");
  const index = await LocalIndex.open({
    dir,
    collection: "a",
    embedder: new CountingEmbedder(),
    fields: { shelf: "string" },
  });
  t.after(async () => {
    await index.close();
    await cleanup(dir);
  });
  const jobs = await index.jobs();
  const queuing = new Proxy(index, {
    get(target, key) {
      if (key === "sync") return (request: never) => jobs.sync(request);
      if (key === "job") return (id: string) => jobs.status(id);
      const value = Reflect.get(target, key, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  }) as Index;
  const bytes = new TextEncoder().encode("red lantern");
  const entry = (id: string, shelf: unknown) => ({
    id,
    uri: `doc://${id}`,
    path: `${id}.png`,
    version: "1",
    fields: { shelf } as never,
  });
  const source: Source = {
    list: async () => [entry("good", "a"), entry("bad", 3)],
    load: async () => ({ bytes, views: [{ view: "", image: bytes }] }),
  };
  const done = await syncSource(queuing, source);
  assert.equal(done.failed, 1);
  assert.deepEqual(
    done.errors?.map((e) => e.id),
    ["bad"],
  );
  assert.equal(done.written, 1);
  assert.equal("jobs" in done, false);
});
