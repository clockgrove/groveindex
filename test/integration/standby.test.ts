import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { test, type TestContext } from "node:test";
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { connect } from "@lancedb/lancedb";
import { isDamage } from "../../src/errors.ts";
import { ADOPTING, FOLLOWING, PUBLISHED, REPAIRING, TRIED } from "../../src/index-format.ts";
import { adoptCopy, Follower } from "../../src/folder-copy.ts";
import { Ledger } from "../../src/ledger.ts";
import type { LocalIndex } from "../../src/local.ts";
import { passOn, serverUrl } from "../../src/pass-on.ts";
import { dropNoted, dropUnused, Silence, SILENT_MS } from "../../src/take-over.ts";
import { serveFolder } from "../../src/ledger-lock.ts";
import { openIndex } from "../../src/open-index.ts";
import { ScriptedEmbedder } from "../../src/scripted.ts";
import { cleanupLast, tempDir } from "../helpers/fixture.ts";
import { until } from "../helpers/until.ts";

const note = (id: string) => ({ id, markdown: `${id} is a note about a lantern` });

test("only a writer that is seen silent for the whole time counts as lost", () => {
  const silence = new Silence();
  /** Reads once a second from `from` on, and says when the first one found the writer lost. */
  const lostAt = (from: number, to: number) => {
    for (let at = from; at < to; at += 1_000) if (silence.unchanged(at, at + 50)) return at;
    return undefined;
  };
  assert.equal(lostAt(0, SILENT_MS), undefined);
  assert.equal(lostAt(SILENT_MS, SILENT_MS + 3_000), SILENT_MS + 1_000);
  // A new record, or a read that failed.
  silence.broken();
  assert.equal(lostAt(100_000, 100_000 + SILENT_MS), undefined);
  // This process did not run for a while, so it cannot say what the writer did.
  assert.equal(silence.unchanged(900_000, 900_050), false);
  assert.equal(lostAt(901_000, 900_000 + SILENT_MS), undefined);
});

async function writer(t: TestContext, answer: (req: IncomingMessage, res: ServerResponse) => void) {
  const server = createServer(answer);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server[Symbol.asyncDispose]());
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

const asked = (headers: Record<string, string> = {}) =>
  new Request("http://second.example/v1/collections/default/put?deadlineMs=9", {
    method: "POST",
    headers: { authorization: "Bearer the-callers", ...headers },
    body: "the body",
  });

test("a request is passed on whole, once, and a failure says whether it may have been done", async (t) => {
  let cut = false;
  const url = await writer(t, async (req, res) => {
    const body = Buffer.concat(await req.toArray()).toString();
    if (cut) return void res.destroy();
    res.writeHead(202, { "content-type": "application/json", "retry-after": "3" });
    res.end(JSON.stringify({ body, url: req.url, key: req.headers.authorization }));
    // What came through one server is not sent on by another.
    await assert.rejects(passOn(asked(req.headers as Record<string, string>), url, [url]), {
      code: "store_locked",
    });
  });
  const answer = await passOn(asked(), url, [url]);
  assert.equal(answer.status, 202);
  assert.equal(answer.headers.get("retry-after"), "3");
  assert.deepEqual(await answer.json(), {
    body: "the body",
    url: "/v1/collections/default/put?deadlineMs=9",
    key: "Bearer the-callers",
  });

  cut = true;
  await assert.rejects(passOn(asked(), url, [url]), { code: "unavailable" });
  // Nothing listens there, or nobody said where the writer is.
  for (const nowhere of ["http://127.0.0.1:1", undefined])
    await assert.rejects(passOn(asked(), nowhere, ["http://127.0.0.1:1"]), {
      code: "store_locked",
      details: { retryAfterMs: 1_000 },
    });
  // The bucket names an address that this server was not given: the credential does not go there.
  let reached = 0;
  const other = await writer(t, (_, res) => {
    reached++;
    res.end();
  });
  await assert.rejects(passOn(asked(), other, [url]), { code: "store_locked", hint: /--peer/ });
  assert.equal(reached, 0);
  for (const wrong of ["a.example.com", "ftp://a", "https://user:pass@a"])
    assert.throws(() => serverUrl(wrong, "--peer"), { code: "invalid_input" });
});

test("another program on the folder shows what is published, and saves nothing", async (t) => {
  const dir = await tempDir("standby");
  cleanupLast(t, dir);
  const index = await openIndex({
    backend: "local",
    dir,
    store: { dir },
    embedder: new ScriptedEmbedder(),
    fields: {},
  });
  t.after(() => index.close());
  await index.put(note("published"));
  const db = await connect(dir);
  t.after(() => db.close());
  const versions = await Promise.all(
    (await db.tableNames()).map(async (name) => [name, await (await db.openTable(name)).version()]),
  );
  await index.put(note("on its way"));
  const found = async () =>
    (await index.find({ words: "lantern" })).hits.map(({ id }) => id).sort();
  const server = serveFolder(dir);
  await writeFile(join(dir, PUBLISHED), JSON.stringify(versions));
  await until(async () => (await found()).join() === "published");
  await assert.rejects(index.put(note("late")), { code: "store_locked" });
  // Once that server was killed, what it left holds nobody back.
  server.release();
  await index.put(note("after"));
  await until(async () => (await found()).join() === "after,on its way,published");
  // And in the folder of a server that stands by, it makes no index of its own.
  const second = await tempDir("standby");
  cleanupLast(t, second);
  await writeFile(join(second, FOLLOWING), "");
  const other = await openIndex({
    backend: "local",
    dir: second,
    store: { dir: second },
    embedder: new ScriptedEmbedder(),
    fields: {},
  });
  t.after(() => other.close());
  await assert.rejects(other.put(note("late")), { code: "store_locked" });
});

test("a server without the index's ledger finds a damaged file, and downloads the folder again once", async (t) => {
  const dir = await tempDir("standby");
  cleanupLast(t, dir);
  const open = (readOnly: boolean) =>
    openIndex({
      backend: "local",
      dir,
      store: { dir },
      embedder: new ScriptedEmbedder(),
      fields: {},
      readOnly,
    }) as Promise<LocalIndex>;
  const writes = await open(false);
  await writes.put(note("one"));
  await writes.close();
  for (const name of await readdir(dir))
    if (name.startsWith("ledger.db")) await rm(join(dir, name));

  const tables = Object.fromEntries(
    (await readdir(dir)).filter((n) => n.endsWith(".lance")).map((n) => [n.slice(0, -6), ""]),
  );
  const told: string[] = [];
  const following = async (unproven: boolean) => {
    const index = await open(true);
    t.after(() => index.close());
    const store = index.lanceStore!;
    store.follows = {
      tables,
      repaired: async () => void told.push("whole"),
      unrepaired: async () => void told.push("still damaged"),
    };
    store.onDamage = (table) => void told.push(table);
    store.unproven = unproven;
    return index;
  };
  // As after a download: all of it is read before the server is ready.
  const whole = await following(true);
  await whole.warm();
  assert.deepEqual([told, await whole.unready()], [["whole"], undefined]);

  // The bytes are wrong, and the size is not. This server has read the files before.
  const serving = await following(false);
  assert.equal((await serving.find({ words: "lantern" })).hits.length, 1);
  const table = Object.keys(tables).find((name) => name.startsWith("documents_"))!;
  const data = join(dir, `${table}.lance`, "data");
  for (const name of await readdir(data)) {
    const { length } = await readFile(join(data, name));
    await writeFile(join(data, name), Buffer.alloc(length, "junk"));
  }
  await assert.rejects(serving.find({ words: "lantern" }), { code: "store_corrupt" });
  await until(async () => told.length === 2);
  assert.equal(told[1], table);
  assert.equal(existsSync(join(dir, "ledger.db")), false);
  // The copy had the same bytes: it says so, and is not ready.
  const again = await following(true);
  await assert.rejects(again.warm(), { code: "store_corrupt" });
  assert.equal(told[2], "still damaged");
  await assert.rejects(again.unready(), { code: "store_corrupt" });

  const left = async () => (await readdir(dir)).filter((name) => name.endsWith(".lance")).length;
  await writeFile(join(dir, REPAIRING), TRIED);
  await dropNoted(dir);
  assert.equal(await left(), Object.keys(tables).length);
  await writeFile(join(dir, REPAIRING), "");
  await dropNoted(dir);
  assert.deepEqual([await left(), await readFile(join(dir, REPAIRING), "utf8")], [0, TRIED]);
});

test("a server follows a copy in a folder whose ledger was never used, and in no index of its own", async (t) => {
  const dir = await tempDir("standby");
  cleanupLast(t, dir);
  // As a start that is refused leaves it.
  new Ledger(dir).close();
  assert.equal(await dropUnused(dir), true);
  assert.equal(existsSync(join(dir, "ledger.db")), false);
  const ledger = new Ledger(dir);
  ledger.atLeast(1);
  ledger.close();
  assert.equal(await dropUnused(dir), false);
  assert.equal(existsSync(join(dir, "ledger.db")), true);
});

test("tables without a ledger stay as they are, unless a note says that they are a copy's", async (t) => {
  const dir = await tempDir("standby");
  cleanupLast(t, dir);
  const table = join(dir, "documents_old.lance");
  await mkdir(table);
  // Nothing listens there: each is refused before it asks the bucket.
  const copy = {
    uri: "s3://b/copy",
    options: { endpoint: "http://127.0.0.1:1" },
    credentialsEnv: { accessKeyId: "KEY", secretAccessKey: "SECRET" },
    env: { KEY: "test", SECRET: "test" },
  };
  const own = { code: "store_settings_invalid", message: /holds an index of its own/ };
  const refused = async (names: string[]) => {
    await assert.rejects(
      Follower.start(dir, copy, () => {}),
      own,
    );
    await assert.rejects(adoptCopy(dir, copy), own);
    assert.deepEqual((await readdir(dir)).filter((name) => !name.startsWith("lock")).sort(), names);
  };
  await refused(["documents_old.lance"]);
  // A start of this version that was refused can have left a ledger that was never used.
  new Ledger(dir).close();
  assert.equal(await dropUnused(dir), false);
  assert.equal(existsSync(join(dir, "ledger.db")), true);
  await rm(join(dir, "ledger.db"));

  // A server that was ended while it followed, took over or repaired starts again.
  for (const note of [FOLLOWING, ADOPTING, REPAIRING]) {
    await writeFile(join(dir, note), "");
    new Ledger(dir).close();
    assert.equal(await dropUnused(dir), true, note);
    assert.deepEqual([existsSync(table), existsSync(join(dir, "ledger.db"))], [true, false]);
    // Also when it is ended again right after that.
    assert.equal(await dropUnused(dir), true, note);
    for (const left of [FOLLOWING, note]) await rm(join(dir, left), { force: true });
  }
});

test("what the decoder says of wrong bytes is damage, and what the system refuses is not", () => {
  const at = ".cargo/registry/src/index-1/lance-file-15.0.0/src/reader.rs:1988:35";
  for (const [message, damage] of [
    [`LanceError(IO): failed to decode Protobuf message: invalid wire type value: 6, ${at}`, true],
    // As Windows writes a path.
    [`LanceError(IO): failed to decode, ${at.replaceAll("/", "\\")}`, true],
    ['task 9 panicked with message "range end index 117 out of range"', true],
    [`LanceError(IO): Too many open files (os error 24), ${at}`, false],
  ] as const)
    assert.equal(isDamage(new Error(message)), damage, message);
});
