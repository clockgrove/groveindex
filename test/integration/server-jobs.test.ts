import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { join } from "node:path";
import { it, type TestContext } from "node:test";
import type { PutResult, PutWritten } from "../../src/contract/documents.ts";
import type { IngestJobStatus, Queued } from "../../src/contract/jobs.ts";
import { waitForJob } from "../../src/portable.ts";
import { createKey } from "../../src/keys.ts";
import { openClient } from "../helpers/client.ts";
import { ScriptedEmbedder } from "../../src/scripted.ts";
import { LocalIndex } from "../../src/local.ts";
import { startServer } from "../../src/server.ts";
import { DEFAULT_KEY_VARIABLE } from "../../src/wire.ts";
import { bearer, keys } from "../helpers/access.ts";
import { cleanup, cleanupLast, tempDir } from "../helpers/fixture.ts";

process.env[DEFAULT_KEY_VARIABLE] = bearer;
const notes = (count: number) =>
  Array.from({ length: count }, (_, i) => ({ id: `note-${i}`, markdown: `lantern number ${i}` }));

async function served(t: TestContext) {
  const dir = await tempDir("server-jobs");
  const open = (collection: string) =>
    LocalIndex.open({ dir, collection, embedder: new ScriptedEmbedder(), fields: {} });
  const indexes = [await open("a"), await open("b")];
  const reader = createKey({ scope: "read", label: "reader" });
  const scoped = createKey({ scope: "write", label: "scoped", collections: ["a"] });
  const server = await startServer({ indexes, keys: [...keys, reader.entry, scoped.entry] });
  t.after(async () => {
    await server.close();
    for (const index of indexes) await index.close();
    await cleanup(dir);
  });
  const call = async (method: "GET" | "POST", path: string, body?: unknown, key = bearer) => {
    const response = await fetch(server.url + path, {
      method,
      headers: { authorization: `Bearer ${key}` },
      ...(body !== undefined && { body: JSON.stringify(body) }),
    });
    return { status: response.status, json: (await response.json()) as never };
  };
  return { url: server.url, call, reader: reader.secret, scoped: scoped.secret };
}

it("answers a large put with its job, and shows and controls jobs only to a permitted key", async (t) => {
  const { url, call, reader, scoped } = await served(t);
  const small = (await call("POST", "/v1/collections/a/put", { documents: notes(2) })).json;
  assert.deepEqual((small as PutWritten).writtenIds, ["note-0", "note-1"]);
  assert.equal("job" in (small as PutResult), false);

  const { job } = (await call("POST", "/v1/collections/a/put", { documents: notes(64) }))
    .json as Queued;
  assert.ok(job);
  const paused = await call("POST", `/v1/jobs/${job}/pause`);
  assert.equal((paused.json as IngestJobStatus).outcome, "paused");
  assert.equal((await call("POST", `/v1/jobs/${job}/resume`)).status, 200);

  for (const [path, key, status] of [
    [`/v1/jobs/${job}`, reader, 403],
    [`/v1/jobs/${job}`, scoped, 403],
    [`/v1/collections/a/jobs/${job}`, scoped, 200],
    [`/v1/collections/b/jobs/${job}`, scoped, 403],
    [`/v1/collections/b/jobs/${job}`, bearer, 404],
    [`/v1/jobs/unknown`, bearer, 404],
  ] as const)
    assert.equal((await call("GET", path, undefined, key)).status, status, path);
  assert.equal((await call("POST", `/v1/jobs/${job}/restart`)).status, 404);

  const remote = await openClient({ url, collection: "a" });
  const done = await waitForJob(remote, job);
  assert.deepEqual([done.outcome, done.committed, done.total], ["committed", 64, 64]);
  assert.equal((await remote.status()).documents, 64);

  const other = await openClient({ url, collection: "b" });
  await assert.rejects(other.job(job), { code: "not_found" });

  const cancelled = await remote.submit({ documents: { id: "late", markdown: "never" } });
  await remote.controlJob(cancelled.job, "pause");
  assert.equal((await remote.controlJob(cancelled.job, "cancel")).outcome, "cancelled");
  assert.equal(await remote.get({ id: "late" }), null);
  const refused = await call("POST", "/v1/collections/a/put", {
    documents: { id: "x", url: "http://example.com/a.md", mediaType: "text/markdown" },
  });
  assert.equal(refused.status, 400);
});

it("fails a private URL in its job without fetching it", async (t) => {
  const { url } = await served(t);
  const remote = await openClient({ url, collection: "a" });
  const { job } = await remote.submit({
    documents: { id: "meta", url: "https://169.254.169.254/latest", mediaType: "text/plain" },
  });
  const done = await waitForJob(remote, job);
  assert.equal(done.outcome, "failed");
  assert.equal(done.errors[0]?.error.code, "invalid_input");
});

it("resumes by itself after the server is killed, committing every document once", async (t) => {
  const dir = await tempDir("server-killed");
  cleanupLast(t, dir);
  const start = async () => {
    const child = spawn(
      process.execPath,
      [join(import.meta.dirname, "../helpers", "slow-server.ts"), dir, JSON.stringify(keys)],
      { stdio: ["ignore", "pipe", "inherit"] },
    );
    const [line] = await once(child.stdout, "data");
    const exited = once(child, "exit");
    return { child, exited, remote: await openClient({ url: String(line).trim() }) };
  };
  const first = await start();
  const { job } = await first.remote.submit({ documents: notes(200) });
  let before: IngestJobStatus;
  do before = await first.remote.job(job);
  while (before.committed === 0);
  first.child.kill("SIGKILL");
  await first.exited;
  assert.equal(before.outcome, "running");

  const second = await start();
  t.after(async () => {
    second.child.kill("SIGKILL");
    await second.exited;
  });
  const done = await waitForJob(second.remote, job);
  assert.deepEqual([done.outcome, done.committed, done.failed], ["committed", 200, 0]);
  const { documents } = await second.remote.list({ limit: 1000 });
  assert.deepEqual(
    documents.map((d) => d.id).sort(),
    notes(200)
      .map((d) => d.id)
      .sort(),
  );
  const { hits } = await second.remote.find({ words: "lantern number 7", limit: 100 });
  assert.equal(hits.filter((hit) => hit.id === "note-7").length, 1);
});
