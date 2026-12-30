import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { channel } from "node:diagnostics_channel";
import { once } from "node:events";
import { chmod, mkdir, readFile, readdir, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { GroveIndexClient, type IndexDescription } from "../../src/client.ts";
import { openIndex } from "../../src/open-index.ts";
import { sharedClient, type SharedOptions } from "../../src/shared.ts";
import { cleanup, tempDir } from "../helpers/fixture.ts";
import { observeStarts } from "../shared-client.ts";

async function fixture(t: TestContext) {
  const folder = await tempDir("shared");
  const options = {
    backend: "shared",
    folder,
    state: join(folder, "state"),
    embedder: "scripted",
  } as const;
  const observer = observeStarts();
  const clients = new Set<{ close(): Promise<void> }>();
  const children = new Set<ReturnType<typeof fork>>();
  t.after(async () => {
    observer.stop();
    for (const child of children) if (child.connected) child.kill();
    for (const client of clients) await client.close();
    await Promise.all(observer.exits.values());
    await cleanup(folder);
  });
  async function open(extra: Partial<SharedOptions> = {}) {
    const client = await openIndex({ ...options, ...extra });
    clients.add(client);
    const pid = (await client.status()).shared!.pid;
    return { client, pid, exit: observer.exits.get(pid) };
  }
  async function program(env: NodeJS.ProcessEnv = {}, extra: Partial<SharedOptions> = {}) {
    const child = fork(
      new URL("../shared-client.ts", import.meta.url),
      [JSON.stringify({ ...options, ...extra })],
      { env: { ...process.env, GROVEINDEX_EMBED_WORDS: undefined, ...env }, execArgv: [] },
    );
    children.add(child);
    const receive = () =>
      new Promise<unknown>((resolve, reject) => {
        const fail = () => reject(Error("Client exited before answering"));
        child.once("exit", fail);
        child.once("message", (message) => {
          child.off("exit", fail);
          resolve(message);
        });
      });
    const result = (await receive()) as {
      pid: number;
      starter: boolean;
      description: IndexDescription;
    };
    async function call(action: string) {
      const answer = receive();
      child.send(action);
      return answer;
    }
    return { ...result, call, child };
  }
  return { options, open, program, clients };
}

test("shared 1 accepts JSON and points object embedders to local", async (t) => {
  const { open, options } = await fixture(t);
  await assert.rejects(openIndex({ ...options, embedder: {} as string }), {
    code: "invalid_input",
    hint: /backend: "local"/,
  });
  const { client } = await open({
    models: options.folder,
    device: "cpu",
    index: join(options.folder, "other"),
    convertWith: [],
    frameEvery: 10,
  });
  assert.equal((await client.describe()).collection, "default");
});

test("shared 2 two clients share writes and exit cleanly, including a killed client", async (t) => {
  const { program } = await fixture(t);
  for (const kill of [false, true]) {
    const a = await program(),
      b = await program();
    assert.equal(a.pid, b.pid);
    assert.ok(a.pid !== a.child.pid && a.pid !== b.child.pid);
    await a.call("put");
    assert.equal(await b.call("find"), "a");
    if (kill) {
      const exit = once(b.child, "exit");
      b.child.kill("SIGKILL");
      await exit;
    } else await b.call("close");
    assert.deepEqual(await a.call("close"), [0, null]);
  }
});

test("shared 2 ten simultaneous opens elect one process", async (t) => {
  const { program } = await fixture(t);
  const group = await Promise.all(Array.from({ length: 10 }, () => program()));
  assert.equal(new Set(group.map((c) => c.pid)).size, 1);
  assert.equal(group.filter((c) => c.starter).length, 1);
  const exits = await Promise.all(group.map((c) => c.call("close")));
  assert.deepEqual(exits.flat(), [0, null]);
});

test("shared 2 finishes runnable jobs and leaves paused jobs", async (t) => {
  const { open } = await fixture(t);
  for (const pause of [false, true]) {
    const { client, exit } = await open();
    const documents = Array.from({ length: 128 }, (_, i) => ({
      id: `${pause}-${i}`,
      markdown: `lantern ${i}`,
    }));
    const { job, outcome } = await client.submit({ documents });
    assert.equal(outcome, "running");
    if (pause) assert.equal((await client.controlJob(job, "pause")).outcome, "paused");
    await client.close();
    assert.deepEqual(await exit, [0, null]);
    const next = await open();
    assert.equal((await next.client.job(job)).outcome, pause ? "paused" : "committed");
    await next.client.close();
    assert.deepEqual(await next.exit, [0, null]);
  }
});

test("shared 2 reconnects on read and tolerates a lost put response", async (t) => {
  const { open } = await fixture(t);
  const { client, pid, exit } = await open();
  await client.put({ id: "a", markdown: "red lantern" });
  process.kill(pid, "SIGKILL");
  await exit;
  assert.equal((await client.find({ words: "lantern" })).hits[0]?.id, "a");
  const next = (await client.status()).shared!.pid;
  assert.notEqual(next, pid);
  const document = { id: "b", markdown: "green lantern" };
  const sent = channel("undici:request:bodySent");
  let killed = false;
  const kill = (event: unknown) => {
    if ((event as { request: { path: string } }).request.path.endsWith("/put")) {
      killed = true;
      process.kill(next, "SIGKILL");
      sent.unsubscribe(kill);
    }
  };
  sent.subscribe(kill);
  try {
    await client.put(document);
  } catch (error) {
    assert.equal((error as { code: string }).code, "unavailable");
  } finally {
    sent.unsubscribe(kill);
  }
  assert.ok(killed);
  await client.put(document);
  assert.equal((await client.status()).documents, 2);
  assert.deepEqual((await client.find({ words: "lantern" })).hits.map((h) => h.id).sort(), [
    "a",
    "b",
  ]);
});

test("shared 3 separates languages and shares collections", async (t) => {
  const { open } = await fixture(t);
  const a = await open({ language: "en" }),
    b = await open({ language: "de" }),
    c = await open({ language: "de", collection: "other" });
  assert.notEqual(a.pid, b.pid);
  assert.equal(b.pid, c.pid);
  for (const [index, language, collection] of [
    [a, "en", "default"],
    [b, "de", "default"],
    [c, "de", "other"],
  ] as const) {
    const d = await index.client.describe();
    assert.deepEqual([d.transcriber?.language, d.collection], [language, collection]);
  }
});

test("shared 4 package versions serve side by side", async (t) => {
  const { options, open, clients } = await fixture(t);
  const { client, pid } = await open();
  const other = await sharedClient(options, GroveIndexClient, "1.0.1");
  clients.add(other);
  assert.notEqual((await other.status()).shared!.pid, pid);
  await client.put({ id: "a", markdown: "red lantern" });
  assert.equal((await other.find({ words: "lantern" })).hits[0]?.id, "a");
});

test("shared 5 resolves embedWords in the opening program", async (t) => {
  const { program } = await fixture(t);
  const a = await program({ GROVEINDEX_EMBED_WORDS: "false" }),
    b = await program();
  assert.notEqual(a.pid, b.pid);
  assert.deepEqual([a.description.embedWords, b.description.embedWords], [false, true]);
  await Promise.all([a.call("close"), b.call("close")]);
});

test("shared 5 resolves converter IDs from the environment and respects explicit options", async (t) => {
  const { program } = await fixture(t);
  const ids = ["mistral-ocr", "other"];
  const a = await program({ GROVEINDEX_CONVERT_WITH: ids.join(",") });
  const b = await program({ GROVEINDEX_CONVERT_WITH: "markdown" }, { convertWith: ids });
  assert.deepEqual(a.description.convertWith, ids);
  assert.equal(a.pid, b.pid);
  await Promise.all([a.call("close"), b.call("close")]);
});

test("shared 6 separates values of a named key", async (t) => {
  const { program } = await fixture(t);
  const run = (value: string) =>
    program({ TEST_SHARED_KEY: value }, { embedderKeyEnv: "TEST_SHARED_KEY" });
  const a = await run("one"),
    b = await run("two");
  assert.notEqual(a.pid, b.pid);
  await Promise.all([a.call("close"), b.call("close")]);
});

test("shared 7 reports startup and model errors separately", async (t) => {
  const { options } = await fixture(t);
  await mkdir(options.state);
  if (process.platform !== "win32") {
    await chmod(options.state, 0o500);
    try {
      await assert.rejects(openIndex(options), (error) => {
        assert.ok(error instanceof Error && "code" in error && "details" in error);
        assert.equal(error.code, "unavailable");
        assert.match((error.details as { reason: string }).reason, /EACCES|EPERM/);
        return true;
      });
    } finally {
      await chmod(options.state, 0o700);
    }
  }
  await assert.rejects(openIndex({ ...options, models: options.folder, embedder: "siglip2" }), {
    code: "model_missing",
  });
});

test("shared 8 owner only record and socket or random pipe", async (t) => {
  const { options, open } = await fixture(t);
  const { pid, client, exit } = await open();
  const dir = join(options.state, "shared");
  const path = join(dir, (await readdir(dir)).find((f) => f.endsWith(".json"))!);
  const read = async () => JSON.parse(await readFile(path, "utf8"));
  const record = await read();
  assert.equal(record.pid, pid);
  if (process.platform === "win32") {
    assert.ok(record.socket.startsWith("\\\\.\\pipe\\"));
    await client.close();
    await exit;
    await open();
    assert.notEqual((await read()).socket, record.socket);
  } else {
    for (const file of [path, record.socket]) {
      assert.equal((await stat(file)).mode & 0o777, 0o600);
      assert.equal((await stat(dirname(file))).mode & 0o777, 0o700);
    }
  }
});
