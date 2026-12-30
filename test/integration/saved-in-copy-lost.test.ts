import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { noBucket } from "../helpers/bucket.ts";
import { tempDir } from "../helpers/fixture.ts";
import { ids, note, place, refused } from "../helpers/saved-in-copy.ts";
import { until } from "../helpers/until.ts";

const timeout = 600_000;

test("a server lost at any point of a save loses nothing it has answered", {
  timeout,
  skip: noBucket,
}, async (t) => {
  const { s3, serve, current, hold } = await place(t);
  let server = await serve();
  const answered: string[] = [];
  const save = async (id: string) => {
    await server.client.put(note(id));
    answered.push(id);
  };
  await save("first");
  await save("second");

  /** Loses the server, starts the next on an empty disk, and checks what it holds. */
  const lost = async (id: string, landed: boolean) => {
    await server.lose();
    server = await serve();
    const held = await ids(server.client);
    assert.deepEqual(held, [...answered, ...(landed ? [id] : [])].sort());
    assert.equal(
      (await server.client.find({ words: "lantern", limit: 100 })).hits.length,
      held.length,
    );
    if (landed) answered.push(id);
    await save(`after-${id}`);
  };

  // Before each file of the save reaches the bucket, the change of `current` included. It is the
  // last, and not every save sends as many before it.
  let last = false;
  for (let nth = 1; !last; nth++) {
    const id = `lost-${nth}`;
    const point = hold((path, n) => {
      last = path.endsWith("/current");
      return last || n === nth;
    });
    const saving = server.client.put(note(id)).catch(() => {});
    await point.arrived;
    await lost(id, false);
    point.release();
    await saving;
    if (last) assert.ok(nth >= 2, "a save sends files before `current`");
  }

  // After `current` has changed, and before the answer.
  const mark = (await current())!.mark;
  s3.late("/current");
  const saving = server.client.put(note("landed")).catch(() => {});
  await until(async () => (await current())!.mark !== mark);
  await lost("landed", true);
  await saving;

  // Several callers at once, lost before `current` changes and after it: what was answered is
  // there, and each of the others is there whole or not at all.
  for (const landed of [false, true]) {
    const group = [0, 1, 2].map((i) => `group-${landed}-${i}`);
    const before = (await current())!.mark;
    const point = landed ? undefined : hold((path) => path.endsWith("/current"));
    if (landed) s3.late("/current");
    const saving = Promise.all(group.map((id) => server.client.put(note(id)).catch(() => {})));
    await (point?.arrived ?? until(async () => (await current())!.mark !== before));
    await server.lose();
    server = await serve();
    const held = await ids(server.client);
    const there = group.filter((id) => held.includes(id));
    assert.deepEqual(held, [...answered, ...there].sort());
    assert.equal(there.length > 0, landed);
    const hits = (await server.client.find({ words: "lantern", limit: 100 })).hits;
    assert.deepEqual(hits.map(({ id }) => id).sort(), held);
    answered.push(...there);
    point?.release();
    await saving;
  }
  await server.stop();
});

test("a save is refused in time while the bucket takes requests and never answers, and nothing answered is lost", {
  timeout,
  skip: noBucket,
}, async (t) => {
  const { s3, serve } = await place(t, true);
  const server = await serve();
  await server.client.put(note("answered"));

  await server.copyClock("idle");
  const before = s3.requests.length;
  s3.silent(true);
  const saving = refused(server.client.put(note("doubtful")));
  await until(async () => s3.requests.length > before);
  await server.copyClock("expire");
  // A proxy such as Cloudflare's gives a request up after 125 seconds.
  const late = await Promise.race([saving, sleep(90_000, undefined, { ref: false })]);
  assert.ok(late, "the save is still not answered after 90 s");
  assert.equal(late.code, "unavailable");
  assert.match(late.message, /may still be kept/);
  // What was not confirmed is not shown, and searches go on.
  assert.deepEqual(await ids(server.client), ["answered"]);
  assert.equal((await server.client.find({ words: "lantern" })).hits.length, 1);

  // The bucket is back: the same save is answered when it is sent again, and it is in the copy.
  s3.silent(false);
  await server.client.put(note("doubtful"));
  assert.deepEqual(await ids(server.client), ["answered", "doubtful"]);
  await server.lose();
  const next = await serve();
  assert.deepEqual(await ids(next.client), ["answered", "doubtful"]);
  await next.stop();
});

test("a server lost in its first publish is followed by one on an empty disk, and other objects stay", {
  timeout,
  skip: noBucket,
}, async (t) => {
  const { s3, serve, current, hold } = await place(t);
  const point = hold((path) => path.endsWith("/current"));
  const dir = await tempDir("first");
  const starting = serve([], dir).catch(() => {});
  await point.arrived;
  // The next server has a folder of its own, and the first one's swap comes too late.
  const server = await serve();
  await server.client.put(note("a"));
  const { mark } = (await current())!;
  point.release();
  await starting;
  assert.equal((await current())!.mark, mark);
  await server.stop();

  // The files of a copy whose record is lost are not those of a first publish.
  await s3.put("other/ledger/old.base", Buffer.from("old"));
  await assert.rejects(serve([], undefined, "other"));
  assert.ok((await fetch(`${s3.url}/other/ledger/old.base`)).ok);
  assert.equal((await fetch(`${s3.url}/copy/probe/first`)).status, 404);
});
