import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { test, type TestContext } from "node:test";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { connect } from "@lancedb/lancedb";
import { FOLLOWING, PUBLISHED } from "../src/index-format.ts";
import { passOn, serverUrl } from "../src/pass-on.ts";
import { Silence, SILENT_MS } from "../src/take-over.ts";
import { serveFolder } from "../src/ledger-lock.ts";
import { openIndex } from "../src/open-index.ts";
import { ScriptedEmbedder } from "../src/scripted.ts";
import { cleanupLast, tempDir } from "./helpers/fixture.ts";
import { until } from "./helpers/until.ts";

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
  await index.put(note("published"));
  const db = await connect(dir);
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
  await assert.rejects(other.put(note("late")), { code: "store_locked" });
});
