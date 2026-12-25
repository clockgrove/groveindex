import assert from "node:assert/strict";
import { readdir, rm, stat, truncate, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { waitForJob } from "../src/client.ts";
import { noBucket } from "./helpers/bucket.ts";
import { ids, note, place, refused } from "./helpers/saved-in-copy.ts";
import { until } from "./helpers/until.ts";

const timeout = 600_000;

/** Sends a plain request for an object of the test's place. */
const objects = (url: string) => (key: string, init?: RequestInit) => fetch(`${url}/${key}`, init);

/** Waits until the server has ended by itself, and answers its exit code and its line of the damage. */
async function damageOf(server: Awaited<ReturnType<Awaited<ReturnType<typeof place>>["serve"]>>) {
  let output = "";
  server.child.stdout.on("data", (chunk) => {
    output += chunk;
  });
  // Until then a search can miss the damaged file, name it, or be refused by a server that ends.
  const failed = new Set<string>();
  await until(async () => {
    await server.client
      .find({ words: "lantern", limit: 100 })
      .catch(({ code }) => failed.add(code));
    return output.includes('"damaged"') || server.child.exitCode !== null;
  });
  const line = output.split("\n").find((line) => line.includes('"damaged"'));
  return { found: JSON.parse(line ?? "{}"), failed };
}

/** The files of the documents table's rows, the largest first. */
async function dataFiles(dir: string) {
  const table = (await readdir(dir)).find((name) => name.startsWith("documents_"))!;
  const files = (await readdir(join(dir, table, "data"))).map((name) => ({
    key: `${table}/data/${name}`,
    path: join(dir, table, "data", name),
  }));
  const sized = await Promise.all(
    files.map(async (f) => ({ ...f, size: (await stat(f.path)).size })),
  );
  return sized.sort((a, b) => b.size - a.size);
}

test("a server that finds its index damaged ends, and its next start repairs it from the copy", {
  timeout,
  skip: noBucket,
}, async (t) => {
  const { s3, serve } = await place(t);
  const object = objects(s3.url);
  let server = await serve();
  const { dir } = server;
  await server.client.put(["a", "b", "removed"].map(note));
  await server.client.remove(["removed"]);
  const { job } = await server.client.submit({ documents: note("queued") });
  await waitForJob(server.client, job);
  const answered = ["a", "b", "queued"];

  const every = (harm: (path: string, size: number) => Promise<void>) => async () => {
    for (const { path, size } of await dataFiles(dir)) await harm(path, size);
  };
  const harms: Record<string, () => Promise<void>> = {
    lost: every((path) => rm(path)),
    "cut short": every((path, size) => truncate(path, size >> 1)),
    // Its size says nothing: only a start that takes no file for a good one repairs this.
    overwritten: every((path, size) => writeFile(path, Buffer.alloc(size, "junk"))),
    "without its newest versions": async () => {
      const { path } = (await dataFiles(dir))[0]!;
      const versions = join(path, "../../_versions");
      for (const name of (await readdir(versions)).sort().slice(0, 2))
        await rm(join(versions, name));
    },
    // The next save gets the number of the lost version, before anything misses that one.
    "without its newest version, and saved to": async () => {
      const { path } = (await dataFiles(dir))[0]!;
      const versions = join(path, "../../_versions");
      const [newest] = (await readdir(versions)).filter((name) => /^\d/.test(name)).sort();
      await rm(join(versions, newest!));
      await refused(server.client.put(note("unanswered")));
    },
    "without its format": () => rm(join(dir, "index_format.lance"), { recursive: true }),
  };
  for (const [how, harm] of Object.entries(harms)) {
    await harm();
    // A job that is accepted now is done after the repair: the damage is no fault of its document.
    const late = `job ${how}`;
    const accepted = await server.client.submit({ documents: note(late) }).catch(() => undefined);
    const { found, failed } = await damageOf(server);
    assert.equal(found.repair, true, how);
    const codes = ["store_corrupt", "index_format_unsupported", "unavailable", "remote_failed"];
    for (const code of failed) assert.ok(codes.includes(code), `${how}: ${code}`);
    await server.closed;
    assert.equal(server.child.exitCode, 75, how);

    server = await serve([], dir);
    await until(async () => (await fetch(`${server.url}/readyz`)).status === 200);
    assert.equal((await object("copy/repair")).status, 404);
    if (accepted) {
      assert.equal((await waitForJob(server.client, accepted.job)).outcome, "committed", how);
      answered.push(late);
    }
    assert.deepEqual(await ids(server.client), [...answered].sort(), how);
    const { hits } = await server.client.find({ words: "lantern", limit: 100 });
    assert.equal(hits.length, answered.length, how);
    const id = `after ${how}`;
    await server.client.put(note(id));
    answered.push(id);
  }
  assert.equal((await server.client.status()).damaged, undefined);
  await server.stop();
});

test("a server whose copy is damaged too stays up, not ready, and says so", {
  timeout,
  skip: noBucket,
}, async (t) => {
  const { s3, serve } = await place(t);
  const object = objects(s3.url);
  const first = await serve();
  const { dir } = first;
  await first.client.put(["a", "b"].map(note));
  // The bytes of a file go wrong in the folder and in the bucket, and its size stays.
  const files = await dataFiles(dir);
  for (const { key, path, size } of files) {
    const junk = Buffer.alloc(size, "junk");
    await writeFile(path, junk);
    assert.equal((await object(`copy/${key}`, { method: "PUT", body: junk })).status, 200);
  }
  assert.equal((await damageOf(first)).found.repair, true);
  await first.closed;

  // The same on the disk it had, and on an empty one.
  for (const at of [dir, undefined]) {
    const next = await serve([], at);
    let answer = "";
    await until(async () => {
      const reply = await fetch(`${next.url}/readyz`);
      assert.equal(reply.status, 503);
      answer = await reply.text();
      return answer.includes("store_corrupt");
    });
    const error = await refused(next.client.find({ words: "lantern" }));
    assert.equal(error.code, "store_corrupt");
    assert.match(error.hint!, /copy in the bucket is damaged too/);
    await sleep(1_000);
    assert.equal(next.child.exitCode, null);
    // A start after that does not download it all again: the files are the ones that were there.
    const inodes = async () =>
      Promise.all((await dataFiles(next.dir)).map(({ path }) => stat(path).then(({ ino }) => ino)));
    if (at) {
      const before = await inodes();
      await next.stop();
      const again = await serve([], at);
      await until(async () =>
        (await (await fetch(`${again.url}/readyz`)).text()).includes("store_corrupt"),
      );
      assert.deepEqual(await inodes(), before);
      await again.stop();
      continue;
    }
    // A rebuild makes it an index that can be used again, and its copy too.
    await next.client.sync({ origin: "source", documents: [], rebuild: true });
    await until(async () => (await fetch(`${next.url}/readyz`)).status === 200);
    assert.equal((await object("copy/repair")).status, 404);
    await next.client.put(note("new"));
    assert.deepEqual(await ids(next.client), ["new"]);
    await next.stop();
  }
});

test("a damaged folder is restored also when a server elsewhere started first", {
  timeout,
  skip: noBucket,
}, async (t) => {
  const { s3, serve } = await place(t);
  const first = await serve();
  await first.client.put(["a", "b"].map(note));
  for (const { path, size } of await dataFiles(first.dir))
    await writeFile(path, Buffer.alloc(size, "junk"));
  assert.equal((await damageOf(first)).found.repair, true);
  await first.closed;
  const ready = (url: string) => until(async () => (await fetch(`${url}/readyz`)).status === 200);
  const other = await serve();
  await ready(other.url);
  assert.equal((await objects(s3.url)("copy/repair")).status, 404);
  await other.stop();
  const back = await serve([], first.dir);
  await ready(back.url);
  assert.equal((await back.client.find({ words: "lantern" })).hits.length, 2);
  await back.stop();
});

test("a copy that lacks a file repairs nothing: the server goes on and says what to do", {
  timeout,
  skip: noBucket,
}, async (t) => {
  const { s3, serve } = await place(t);
  const object = objects(s3.url);
  const server = await serve();
  await server.client.put(["a", "b"].map(note));
  for (const { key, path } of await dataFiles(server.dir)) {
    await rm(path);
    assert.ok((await object(`copy/${key}`, { method: "DELETE" })).ok);
  }
  const { found } = await damageOf(server);
  assert.equal(found.repair, false);
  assert.equal(server.child.exitCode, null);
  assert.equal((await refused(server.client.find({ words: "lantern" }))).code, "store_corrupt");
  await server.stop();
});
