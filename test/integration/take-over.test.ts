import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import type { Current } from "../../src/bucket-copy.ts";
import { GroveIndexClient } from "../../src/client.ts";
import { bearer } from "../helpers/access.ts";
import { noBucket, realBucket, throughBucket } from "../helpers/bucket.ts";
import { cleanupLast, tempDir } from "../helpers/fixture.ts";
import { dataFiles, ids, note, refused } from "../helpers/saved-in-copy.ts";
import { serveProcess } from "../helpers/serve.ts";
import { until, within } from "../helpers/until.ts";

const timeout = 600_000;
const noSignal = process.platform === "win32" && "Windows cannot pause a program";
// The two servers must observe real, consecutive bucket reads and writer heartbeats
// for a full silence window. A clock jump is treated as an outage and resets the count.
const SILENT = 35_000;
const TAKEN = 90_000;

/** A server that should end does so soon, or the test says so before its own time is over. */
const ended = ({ closed }: { closed: Promise<unknown> }) =>
  within(closed, "The server ends", TAKEN);

/** Waits until a snapshot is whole, and fails with what the server says when it cannot be taken. */
const taken = (client: GroveIndexClient, id: string) =>
  until(async () => {
    const { snapshots, error } = await client.snapshots();
    assert.equal(error, undefined);
    return snapshots.some((kept) => kept.id === id);
  }, TAKEN);

async function freePort() {
  const server = createServer().listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;
  await server[Symbol.asyncDispose]();
  return port;
}

/** A host: a folder, a port, and a way to the one bucket that the test can cut for it alone. */
async function host(t: TestContext, real: ReturnType<typeof realBucket>) {
  const s3 = await throughBucket(t, real);
  const dir = await tempDir("take-over");
  cleanupLast(t, dir);
  const port = await freePort();
  const url = `http://127.0.0.1:${port}`;
  const peers: string[] = [];
  const start = async (flags?: string[], env: Record<string, string> = {}, clock = false) => {
    const backup = ["--backup", `${s3.root}/backup`];
    flags ??= [
      ...backup,
      "--take-over",
      "--own-url",
      url,
      ...peers.flatMap((peer) => ["--peer", peer]),
    ];
    const copy = ["--copy", `${s3.root}/copy`, "--copy-endpoint", s3.endpoint];
    return serveProcess(
      t,
      ["--index", dir, ...copy, "--port", String(port), ...flags],
      {
        AWS_ACCESS_KEY_ID: s3.credentials.accessKeyId,
        AWS_SECRET_ACCESS_KEY: s3.credentials.secretAccessKey,
        ...env,
      },
      ".",
      clock,
    );
  };
  const ok = (path: string) =>
    fetch(`${url}${path}`).then(
      ({ status }) => status === 200,
      () => false,
    );
  return {
    s3,
    dir,
    url,
    peers,
    start,
    // One try: a save that is sent again could be answered by the other server.
    client: new GroveIndexClient({ url, key: bearer, retries: 0 }),
    ready: () => until(() => ok("/readyz")),
    writes: () => ok("/writez"),
  };
}

async function pair(t: TestContext) {
  const real = realBucket(t);
  const a = await host(t, real);
  const b = await host(t, real);
  a.peers.push(b.url);
  b.peers.push(a.url);
  const first = await a.start();
  await a.ready();
  await a.client.put(note("first"));
  const second = await b.start();
  await b.ready();
  assert.deepEqual([await a.writes(), await b.writes()], [true, false]);
  return { a, b, first, second };
}

test("the second server answers for a writer that lives, takes over from one that is killed, and loses nothing", {
  timeout,
  skip: noBucket,
}, async (t) => {
  const { a, b, first } = await pair(t);
  // What only the writer does goes to it, also through the second server.
  await b.client.put(note("through"));
  assert.deepEqual(await ids(a.client), ["first", "through"]);
  const status = await b.client.status();
  assert.deepEqual(status.copy, { writer: false, lacking: 0, publishing: false });
  assert.equal(status.removal, undefined);

  // One upload that takes longer than a writer may be silent, then nothing to save for as long.
  let held = false;
  a.s3.onPut(async (path) => {
    if (held || !path.includes(".lance/data/")) return;
    held = true;
    await sleep(SILENT);
  });
  await a.client.put(note("slow"));
  a.s3.onPut(undefined);
  assert.ok(held);
  await sleep(SILENT);
  assert.deepEqual([await a.writes(), await b.writes()], [true, false]);

  const answered = ["first", "slow", "through"];
  const saves = (async () => {
    for (let i = 0; ; i++) {
      await a.client.put(note(`save-${i}`));
      answered.push(`save-${i}`);
    }
  })().catch(() => {});
  await until(async () => answered.length > 3);
  // Kill the writer while a later save is uploading, before its swap.
  const uploading = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  a.s3.onPut(async (path) => {
    if (!path.includes(".lance/data/")) return;
    uploading.resolve();
    await release.promise;
  });
  await uploading.promise;
  first.child.kill("SIGKILL");
  release.resolve();
  a.s3.onPut(undefined);
  await saves;
  assert.ok(answered.length > 3);
  assert.equal((await refused(b.client.put(note("early")))).code, "store_locked");
  await until(b.writes, TAKEN);
  // The save that was cut off may be there too.
  const cut = `save-${answered.length - 3}`;
  const kept = async (of: typeof b) => (await ids(of.client)).filter((id) => id !== cut);
  assert.deepEqual(await kept(b), [...answered].sort());
  await b.client.put(note("after"));

  // The one that was killed comes back as the second, with what the other one saved.
  await a.start();
  await a.ready();
  assert.deepEqual([await a.writes(), await b.writes()], [false, true]);
  assert.equal(existsSync(join(a.dir, "ledger.db")), false);
  await until(async () => (await ids(a.client)).includes("after"));
  // The one that writes now takes the snapshots, also when the other one is asked.
  const id = await a.client.takeSnapshot();
  await taken(a.client, id);
  assert.equal((await b.client.status()).backup?.last?.id, id);
  assert.deepEqual(await kept(a), [...answered, "after"].sort());
});

test("a writer that was paused or cut off confirms nothing once it is replaced, and ends", {
  timeout,
  skip: noSignal || noBucket,
}, async (t) => {
  const { a, b, first, second } = await pair(t);
  first.child.kill("SIGSTOP");
  await until(b.writes, TAKEN);
  await b.client.put(note("b"));
  const late = refused(a.client.put(note("late")));
  first.child.kill("SIGCONT");
  await late;
  await ended(first);
  assert.equal(first.child.exitCode, 75);

  await a.start();
  await a.ready();
  // Now the other one cannot reach the bucket. Its save waits, and is not confirmed.
  b.s3.down(true);
  const waiting = refused(b.client.put(note("cut off")));
  await until(a.writes, TAKEN);
  await a.client.put(note("a"));
  b.s3.down(false);
  await waiting;
  await ended(second);
  assert.equal(second.child.exitCode, 75);
  assert.deepEqual(await ids(a.client), ["a", "b", "first"]);
});

test("a takeover that was cut short is made again, and every server has the setting or none", {
  timeout,
  skip: noBucket,
}, async (t) => {
  const real = realBucket(t);
  const a = await host(t, real);
  const b = await host(t, real);
  const current = async () => (await (await fetch(`${a.s3.url}/copy/current`)).json()) as Current;

  // The writer of an index turns the setting on, and no other server does.
  const plain = await a.start([]);
  await a.client.put(note("a"));
  // Windows ends a program at once, so the copy must have the save by then.
  await until(async () => (await a.client.status()).copy?.lacking === 0);
  plain.child.kill("SIGTERM");
  await ended(plain);
  await assert.rejects(b.start(), /do not take over by themselves/);
  let server = await a.start();
  assert.deepEqual((await current()).needs, ["take-over"]);
  for (const flags of [[], ["--saved-in-copy"]])
    await assert.rejects(b.start(flags), /--take-over|not its writer/);
  server.child.kill("SIGTERM");
  await ended(server);

  // It goes on in place, with no wait.
  server = await a.start();
  assert.equal(await a.writes(), true);
  server.child.kill("SIGKILL");
  await ended(server);

  // Killed when the ledger was in place, and its last sign of life was not noted there yet.
  await writeFile(join(a.dir, "adopting"), "");
  server = await a.start();
  assert.equal(await a.writes(), false);
  await until(a.writes, TAKEN);
  assert.deepEqual(await ids(a.client), ["a"]);
  assert.equal(existsSync(join(a.dir, "adopting")), false);
  server.child.kill("SIGKILL");
  await ended(server);

  // Both disks are lost, and the bucket has it all.
  await rm(a.dir, { recursive: true });
  server = await a.start();
  await until(a.writes, TAKEN);
  assert.deepEqual(await ids(a.client), ["a"]);
  if (noSignal) return;

  // A server without the setting does not take the index over when told, unless it is to end it.
  const follow = ["--follow", "--saved-in-copy"];
  const lacking = await b.start(follow);
  let said = "";
  lacking.child.stderr.on("data", (chunk) => {
    said += chunk;
  });
  lacking.child.kill("SIGUSR2");
  await until(async () => said.includes("started without --take-over"));
  assert.deepEqual((await current()).needs, ["take-over"]);
  assert.deepEqual([await a.writes(), await b.writes()], [true, false]);
  lacking.child.kill("SIGTERM");
  await ended(lacking);
  const ending = await b.start(follow, { GROVEINDEX_TAKE_OVER: "false" });
  ending.child.kill("SIGUSR2");
  await until(b.writes, TAKEN);
  assert.equal((await current()).needs, undefined);
  await ended(server);
});

test("a server that finds its files damaged leaves the index to the other one, and a damaged copy goes round no circle", {
  timeout,
  skip: noBucket,
}, async (t) => {
  const { a, b, first, second: standing } = await pair(t);
  const search = (of: typeof a) => of.client.find({ words: "lantern" }).catch(() => {});
  const missed = async (of: typeof a, server: typeof first) => {
    let said = "";
    for (const stream of [server.child.stdout, server.child.stderr])
      stream.on("data", (chunk) => {
        said += chunk;
      });
    await until(async () => {
      await search(of);
      return server.child.exitCode !== null;
    }).catch((error) => {
      throw new Error(`The server goes on, and says: ${said}`, { cause: error });
    });
  };
  const repair = async () => (await fetch(`${a.s3.url}/copy/repair`)).status;

  // One that stands by gets its files again, and the writer goes on.
  for (const { path, size } of await dataFiles(b.dir))
    await writeFile(path, Buffer.alloc(size, "junk"));
  await missed(b, standing);
  assert.equal(standing.child.exitCode, 75);
  const second = await b.start();
  await b.ready();
  assert.deepEqual([await a.writes(), await ids(b.client)], [true, ["first"]]);
  assert.equal(existsSync(join(b.dir, "repairing")), false);

  for (const { path } of await dataFiles(a.dir)) await rm(path);
  await missed(a, first);
  assert.equal(first.child.exitCode, 75);
  const again = await a.start();
  await a.ready();
  await until(b.writes, TAKEN);
  await b.ready();
  await until(async () => (await repair()) === 404);
  await b.client.put(note("after"));
  await until(async () => (await ids(a.client)).length === 2);
  assert.deepEqual(await ids(a.client), ["after", "first"]);
  assert.equal(existsSync(join(a.dir, "repairing")), false);
  again.child.kill("SIGKILL");
  await ended(again);

  // Now the bytes are wrong in the folder and in the bucket, each file at its size.
  for (const { key, path, size } of await dataFiles(b.dir)) {
    const body = Buffer.alloc(size, "junk");
    await writeFile(path, body);
    const put = await fetch(`${b.s3.url}/copy/${key}`, { method: "PUT", body });
    assert.equal(put.status, 200);
  }
  await missed(b, second);
  assert.equal(second.child.exitCode, 75);
  const last = await b.start(undefined, {}, true);
  const reason = async () => (await fetch(`${last.url}/readyz`)).text();
  await until(async () => (await b.writes()) && (await reason()).includes("store_corrupt"), TAKEN);
  // With no peer left, advance this writer through a silence window of checks.
  await last.copyClock("silence");
  await search(b);
  assert.equal(await b.writes(), true);
  assert.equal(last.child.exitCode, null);
  const error = await refused(b.client.status());
  assert.match(error.hint!, /copy in the bucket is damaged too/);
});

test("an index with two servers goes back to a snapshot, and the second one takes over no half of it", {
  timeout,
  skip: noBucket,
}, async (t) => {
  const { a, b, first } = await pair(t);
  await a.client.put(note("kept"));
  // The upload to hold: a small one is given up before a writer counts as silent.
  const markdown = randomBytes(400_000).toString("hex").replace(/.{8}/g, "$& ");
  await a.client.put({ id: "large", markdown });
  await taken(a.client, await a.client.takeSnapshot());
  await a.client.put(note("new"));
  await a.client.put(note("large"));
  await a.client.remove(["first"]);

  // The restored state is on its way for longer than a writer may be silent.
  const held = Promise.withResolvers<boolean>();
  let holds = false;
  a.s3.onPut(async (path) => {
    if (holds || !/\/copy\/documents_[^/]+\/data\//.test(path)) return;
    holds = true;
    await sleep(SILENT);
    held.resolve(await b.writes());
  });
  // Through the second server, as every request that only the writer can do.
  const begun = await b.client.restoreSnapshot("latest");
  assert.equal(await within(held.promise, "The restored state is sent", TAKEN + SILENT), false);
  await ended(first);
  assert.equal(first.child.exitCode, 75);

  await a.start();
  await until(async () => (await a.writes()) || (await b.writes()), TAKEN);
  for (const { client, ready } of [a, b]) {
    await ready();
    assert.deepEqual(await ids(client), ["kept", "large"]);
  }
  const { client } = (await a.writes()) ? a : b;
  const { restored } = (await client.status()).copy!;
  assert.equal(restored!.id, begun.id);
  assert.deepEqual(
    restored!.notInIt.ids!.map(({ id }) => id),
    ["large", "new"],
  );
});
