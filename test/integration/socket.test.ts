import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { channel } from "node:diagnostics_channel";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { stat, writeFile } from "node:fs/promises";
import type { IncomingMessage, Server } from "node:http";
import type { Socket } from "node:net";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { test, type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { Agent, fetch } from "undici";
import { GroveIndexClient, waitForJob } from "../../src/client.ts";
import { FOLDER_FIELDS } from "../../src/folder.ts";
import { LocalIndex } from "../../src/local.ts";
import { openIndex } from "../../src/open-index.ts";
import { ScriptedEmbedder } from "../../src/scripted.ts";
import { startServer, type RunningServer } from "../../src/server.ts";
import { bearer as key, configFile, keys } from "../helpers/access.ts";
import { cleanup, tempDir } from "../helpers/fixture.ts";

const windows = process.platform === "win32";

async function fixture(t: TestContext) {
  const dir = await tempDir("ipc");
  const socket = windows ? "\\\\.\\pipe\\" + randomUUID() : join(dir, "s");
  const local = await LocalIndex.open({
    dir: join(dir, "index"),
    embedder: new ScriptedEmbedder(),
    fields: FOLDER_FIELDS,
  });
  const servers: RunningServer[] = [];
  const lines: string[] = [];
  const options = { socket, keys, indexes: [local], log: (line: string) => lines.push(line) };
  async function start() {
    const server = await startServer(options);
    servers.push(server);
    return server;
  }
  const client = new GroveIndexClient({ socketPath: socket, key });
  t.after(async () => {
    await client.close();
    for (const server of servers) await server.close();
    await local.close();
    await cleanup(dir);
  });
  return { dir, socket, client, local, start, options, lines };
}

test("listener uses only a socket, logs it and removes it on close", async (t) => {
  const { socket, start, options, lines, client } = await fixture(t);
  for (const conflict of [{ host: "localhost" }, { port: 0 }])
    await assert.rejects(startServer({ ...options, ...conflict }), { code: "invalid_input" });
  const server = await start();
  assert.equal(server.url, "http://localhost");
  assert.equal(
    lines.map((line) => JSON.parse(line)).find((entry) => entry.event === "started").socket,
    socket,
  );
  assert.equal((await client.status()).backend, "server");
  await server.close();
  if (!windows) assert.equal(existsSync(socket), false);
});

test("options select the socket for openIndex and reject mixed transports", async (t) => {
  const { start, socket: socketPath } = await fixture(t);
  const both = { url: "http://localhost", socketPath, key };
  assert.throws(() => new GroveIndexClient(both), { code: "invalid_input" });
  await assert.rejects(openIndex({ backend: "server", ...both }), { code: "invalid_input" });
  await start();
  const index = await openIndex({ backend: "server", socketPath, key });
  try {
    assert.equal((await index.status()).backend, "server");
  } finally {
    await index.close();
  }
});

test("operations use authenticated HTTP through a private socket or Windows pipe", async (t) => {
  const { start, socket, client } = await fixture(t);
  await start();
  if (!windows) assert.equal((await stat(socket)).mode & 0o777, 0o600);
  const agent = new Agent({ connect: { socketPath: socket } });
  try {
    const options = {
      method: "POST",
      headers: { authorization: "Bearer wrong", "content-type": "application/json" },
      body: "{}",
      dispatcher: agent,
    };
    const response = await fetch("http://localhost/v1/collections/default/status", options);
    assert.equal(response.status, 401);
    await response.text();
  } finally {
    await agent.close();
  }
  await exercise(client);
});

test("TCP reference answers for the same requests", async (t) => {
  const { local } = await fixture(t);
  const server = await startServer({ indexes: [local], keys, log: () => {} });
  try {
    await exercise(new GroveIndexClient({ url: server.url, key }));
  } finally {
    await server.close();
  }
});

async function exercise(client: GroveIndexClient) {
  const put = await client.put({ id: "a", markdown: "red lantern" });
  assert.ok("writtenIds" in put);
  assert.deepEqual(put.writtenIds, ["a"]);
  assert.equal((await client.find({ words: "lantern" })).hits[0]?.id, "a");
  assert.equal((await client.get({ id: "a" }))?.id, "a");
  const { job } = await client.submit({ documents: { id: "b", markdown: "blue lantern" } });
  assert.equal((await waitForJob(client, job)).outcome, "committed");
  assert.equal((await client.patch("b", { folder: "draft" })).patched, 1);
  assert.equal((await client.get({ id: "b" }))?.fields.folder, "draft");
  assert.equal((await client.remove("a")).removed, 1);
  assert.equal(await client.get({ id: "a" }), null);
  assert.equal((await client.status()).backend, "server");
}

test("recovery after a killed CLI server", { timeout: 60000 }, async (t) => {
  const { dir, socket, start, client } = await fixture(t);
  const child = spawn(
    process.execPath,
    [
      "src/gidx.ts",
      "serve",
      "--config",
      await configFile(),
      "--index",
      join(dir, "child"),
      "--socket",
      socket,
      "--embedder",
      "scripted",
      "--json",
    ],
    { stdio: ["ignore", "pipe", "inherit"] },
  );
  const closed = once(child, "close");
  try {
    const output = createInterface({ input: child.stdout });
    const first = await output[Symbol.asyncIterator]().next();
    assert.ok(first.value);
    assert.equal(JSON.parse(first.value).url, "http://localhost");
    assert.equal((await client.status()).backend, "server");
  } finally {
    child.kill("SIGKILL");
    await closed;
  }
  if (!windows) assert.ok((await stat(socket)).isSocket());
  await start();
  assert.equal((await client.status()).backend, "server");
});

test("contention leaves the winner reachable", async (t) => {
  const { start, client } = await fixture(t);
  const results = await Promise.allSettled([start(), start()]);
  assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
  assert.equal(results.find((r) => r.status === "rejected")?.reason.code, "store_locked");
  assert.equal((await client.status()).backend, "server");
});

test("visibility of file addresses and provenance is opt-in", async (t) => {
  const { dir, local } = await fixture(t);
  const file = join(dir, "memo.md");
  const uri = pathToFileURL(file).href;
  await writeFile(file, "red lantern");
  await local.put({ id: "memo", file, sourceUri: uri });
  const query = { words: "lantern" };
  const original = (await local.find(query)).hits[0];
  assert.equal(original?.uri, uri);
  assert.equal(original.provenance.sourcePath, file);
  assert.equal(original.provenance.sourceUri, uri);
  for (const showPaths of [undefined, true]) {
    const server = await startServer({
      indexes: [local],
      keys,
      listen: false,
      showPaths,
      log: () => {},
    });
    try {
      const client = new GroveIndexClient({
        url: server.url,
        key,
        fetch: (url, init) => server.fetch(new Request(url, init)),
      });
      const hit = (await client.find(query)).hits[0];
      for (const item of [
        await client.get({ id: "memo" }),
        (await client.list()).documents[0],
        hit,
      ]) {
        assert.equal(item?.uri, showPaths ? uri : "memo");
      }
      assert.equal(hit?.provenance.sourcePath, showPaths ? file : undefined);
      assert.equal(hit?.provenance.sourceUri, showPaths ? uri : undefined);
    } finally {
      await server.close();
    }
  }
});

test("connection survives idle time and ends at client close", { timeout: 30000 }, async (t) => {
  const { start, client } = await fixture(t);
  await start();
  const requests = channel("http.server.request.start");
  const sockets: Socket[] = [];
  const timeouts: number[] = [];
  const observe = (event: unknown) => {
    const { request, server } = event as { request: IncomingMessage; server: Server };
    sockets.push(request.socket);
    timeouts.push(server.keepAliveTimeout);
  };
  requests.subscribe(observe);
  t.after(() => {
    requests.unsubscribe(observe);
  });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  await client.status();
  // Undici schedules its idle timer on the turn after the response.
  await setImmediate();
  await setImmediate();
  t.mock.timers.tick(6500);
  await client.status();
  assert.deepEqual(timeouts, [0, 0]);
  assert.equal(sockets[0], sockets[1]);
  const closed = once(sockets[0]!, "close");
  await client.close();
  await closed;
});
