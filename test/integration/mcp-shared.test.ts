import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { channel } from "node:diagnostics_channel";
import { once } from "node:events";
import { chmod, mkdir, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { Readable } from "node:stream";
import { test, type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { hold } from "../../src/ledger-lock.ts";
import { cleanup, tempDir } from "../helpers/fixture.ts";

async function fixture(t: TestContext, electionClock = false) {
  const root = await tempDir("mcp-shared");
  const folder = join(root, "folder");
  const state = join(root, "state");
  await mkdir(folder);
  await mkdir(state);
  const clients = new Set<Client>();
  t.after(async () => {
    for (const client of clients) await client.close();
    await chmod(state, 0o700);
    await cleanup(root);
  });
  async function session(...flags: string[]) {
    const client = new Client({ name: "test", version: "0" });
    clients.add(client);
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [
        ...(electionClock
          ? ["--import", new URL("../helpers/election-clock.ts", import.meta.url).href]
          : []),
        join(import.meta.dirname, "../../src/cli.ts"),
        "mcp",
        "--folder",
        folder,
        "--state",
        state,
        "--models",
        join(root, "models"),
        "--embedder",
        "scripted",
        ...flags,
      ],
      env: process.env as Record<string, string>,
      stderr: electionClock ? "pipe" : "ignore",
    });
    // Observe the real exit code so the SDK's forced shutdown cannot satisfy the test.
    let child: ChildProcess | undefined;
    const starts = channel("child_process");
    const observe = (event: unknown) => {
      child = (event as { process: ChildProcess }).process;
    };
    starts.subscribe(observe);
    try {
      await client.connect(transport);
    } finally {
      starts.unsubscribe(observe);
    }
    assert.ok(child);
    assert.equal(child.pid, transport.pid);
    const exited = once(child, "exit");
    return {
      stderr: transport.stderr,
      async call(name: string, args: Record<string, unknown> = {}) {
        const result = await client.callTool({ name, arguments: args });
        assert.notEqual(result.isError, true, JSON.stringify(result.content));
        // biome-ignore lint/suspicious/noExplicitAny: each tool's result is checked at the call site
        return result.structuredContent as Record<string, any>;
      },
      async close() {
        await client.close();
        assert.deepEqual(await exited, [0, null]);
        clients.delete(client);
      },
    };
  }
  return { folder, state, session };
}

async function gone(pid: number) {
  assert.ok(Number.isSafeInteger(pid) && pid > 0);
  for (let i = 0; i < 200; i++) {
    try {
      process.kill(pid, 0);
    } catch (error) {
      assert.equal((error as NodeJS.ErrnoException).code, "ESRCH");
      return;
    }
    await sleep(50);
  }
  assert.fail(`shared process ${pid} still running`);
}

test("two sessions share writes and exit after stdin closes", async (t) => {
  const { session, folder } = await fixture(t);
  const a = await session();
  const b = await session();
  const first = await a.call("status");
  const pid = first.shared.pid;
  assert.ok(pid > 0, first.reason);
  assert.deepEqual((await b.call("status")).shared, { pid });
  await writeFile(join(folder, "bird.md"), "heron");
  await a.call("index");
  const result = await b.call("find", { words: "heron" });
  assert.equal(result.fresh, true);
  assert.match(result.hits[0].shared.uri, /^file:/);
  await writeFile(join(folder, "other.md"), "finch");
  assert.equal((await b.call("status")).fresh, false);
  await a.call("put", { documents: [{ id: "note", markdown: "red lantern" }] });
  assert.ok(
    (await b.call("find", { words: "lantern" })).hits.some(
      (hit: { shared: { id: string } }) => hit.shared.id === "note",
    ),
  );
  await b.close();
  assert.deepEqual((await a.call("status")).shared, { pid });
  await a.close();
  await gone(pid);
});

test("MCP sessions share the process across collections", async (t) => {
  const { session } = await fixture(t);
  const first = await session();
  const second = await session("--collection", "other");
  const { shared } = await first.call("status");
  assert.ok(shared.pid > 0);
  assert.deepEqual((await second.call("status")).shared, shared);
  await first.close();
  assert.deepEqual((await second.call("status")).shared, shared);
  await second.close();
  await gone(shared.pid);
});

test("next call reconnects after a killed process", async (t) => {
  const { session } = await fixture(t);
  const a = await session();
  await a.call("put", { documents: [{ id: "note", markdown: "red lantern" }] });
  const status = await a.call("status");
  const pid = status.shared.pid;
  assert.ok(pid > 0, status.reason);
  process.kill(pid, "SIGKILL");
  await gone(pid);
  assert.equal((await a.call("find", { words: "lantern" })).hits[0].shared.id, "note");
  const next = (await a.call("status")).shared.pid;
  assert.ok(next > 0 && next !== pid);
  await a.close();
  await gone(next);
});

test("opt-out reports why the index is local", async (t) => {
  const { session } = await fixture(t);
  const a = await session("--no-shared");
  const status = await a.call("status");
  assert.equal(status.shared, false);
  assert.equal(status.reason, "--no-shared");
  await a.close();
});

test("the next call waits through a slow election after a killed process", async (t) => {
  const { session, state } = await fixture(t, true);
  const a = await session();
  const status = await a.call("status");
  const pid = status.shared.pid;
  assert.ok(pid > 0, status.reason);
  process.kill(pid, "SIGKILL");
  await gone(pid);
  const dir = join(state, "shared");
  const name = (await readdir(dir)).find((name) => name.endsWith(".start.lock"));
  assert.ok(name);
  const starter = hold(join(dir, name));
  assert.ok(starter);
  assert.ok(a.stderr instanceof Readable);
  const lines = createInterface({ input: a.stderr });
  let elapsed = false;
  lines.on("line", (line) => {
    if (line === "election retried after 12000 ms") {
      elapsed = true;
      starter.release();
    }
  });
  try {
    await a.call("put", { documents: [{ id: "note", markdown: "red lantern" }] });
    assert.ok(elapsed);
    const next = (await a.call("status")).shared.pid;
    assert.ok(next > 0 && next !== pid);
    await a.close();
    await gone(next);
  } finally {
    lines.close();
    starter.release();
  }
});

test("an unreachable owner with a held lock falls back and exits", async (t) => {
  const { session, state } = await fixture(t, true);
  const seed = await session();
  const { shared } = await seed.call("status");
  await seed.close();
  if (shared) await gone(shared.pid);
  const dir = join(state, "shared");
  const election = (await readdir(dir)).find((name) => name.endsWith(".start.lock"));
  assert.ok(election);
  const base = join(dir, election.slice(0, -".start.lock".length));
  const lock = hold(base + ".lock");
  assert.ok(lock);
  try {
    await writeFile(
      base + ".json",
      JSON.stringify({ socket: join(state, "absent"), key: "unused" }),
    );
    const client = await session();
    const status = await client.call("status");
    assert.equal(status.shared, false);
    assert.match(status.reason, /did not answer on its socket/);
    await client.call("index");
    await client.close();
  } finally {
    lock.release();
  }
});

test("read-only state falls back to a working local index", async (t) => {
  const { session, state } = await fixture(t);
  if (process.platform === "win32") await writeFile(join(state, "shared"), "blocked");
  else await chmod(state, 0o500);
  const a = await session();
  const status = await a.call("status");
  assert.equal(status.shared, false);
  assert.match(status.reason, /EACCES|EPERM|EEXIST|ENOTDIR/);
  await a.call("index");
  await a.call("put", { documents: [{ id: "note", markdown: "red lantern" }] });
  assert.equal((await a.call("find", { words: "lantern" })).hits[0].shared.id, "note");
  await a.call("remove", { ids: ["note"] });
  assert.equal((await a.call("status")).documents, 0);
  await a.close();
});

test("missing local models still allow a readiness check", async (t) => {
  const { session } = await fixture(t);
  const a = await session("--embedder", "siglip2");
  const status = await a.call("status");
  assert.equal(status.baseline.ready, false);
  assert.equal(status.reranker.name, "none");
  assert.ok(status.reranker.reason);
  await a.close();
});

test("MCP distinguishes explicit none from the default in shared and private sessions", async (t) => {
  const { session } = await fixture(t);
  for (const flags of [[], ["--no-shared"]]) {
    const plain = await session(...flags);
    const explicit = await session(...flags, "--reranker", "none");
    assert.deepEqual((await plain.call("status")).reranker, {
      name: "none",
      reason: "requires default local models",
    });
    assert.deepEqual((await explicit.call("status")).reranker, {
      name: "none",
      reason: "--reranker none",
    });
    await explicit.close();
    await plain.close();
  }
});
