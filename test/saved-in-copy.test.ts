import assert from "node:assert/strict";
import { readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import type { Current } from "../src/bucket-copy.ts";
import { GroveIndexClient, waitForJob } from "../src/client.ts";
import { GroveIndexError } from "../src/errors.ts";
import { Ledger } from "../src/ledger.ts";
import { Follower } from "../src/folder-copy.ts";
import type { LanceStore } from "../src/lance-store.ts";
import type { LocalIndex } from "../src/local.ts";
import { openIndex } from "../src/open-index.ts";
import { ScriptedEmbedder } from "../src/scripted.ts";
import { bearer, configFile, keys } from "./helpers/access.ts";
import { startConditionalS3 } from "./helpers/conditional-s3.ts";
import { cleanupLast, tempDir } from "./helpers/fixture.ts";
import { serveEnv, serveProcess } from "./helpers/serve.ts";
import { until } from "./helpers/until.ts";

const timeout = 600_000;
const note = (id: string) => ({ id, markdown: `${id} is a note about a lantern` });

/** A bucket, and what starts a server whose saves wait for its copy there, each on a folder of its own. */
async function place(t: TestContext) {
  const s3 = await startConditionalS3(t);
  const env = {
    AWS_ACCESS_KEY_ID: s3.credentials.accessKeyId,
    AWS_SECRET_ACCESS_KEY: s3.credentials.secretAccessKey,
  };
  const serve = async (flags: string[] = [], on?: string, place = "copy") => {
    const copy = ["--copy", `s3://${s3.bucket}/${place}`, "--copy-endpoint", s3.endpoint];
    const dir = on ?? (await tempDir("saved-in-copy"));
    cleanupLast(t, dir);
    const server = await serveProcess(
      t,
      ["--index", dir, ...copy, "--saved-in-copy", ...flags],
      env,
    );
    // One try: a save that is sent again would be answered by the next server.
    const client = new GroveIndexClient({ url: server.url, key: bearer, retries: 0 });
    /** The container is lost: the process is killed, and its disk is gone. */
    const lose = async () => {
      server.child.kill("SIGKILL");
      await server.closed;
      await rm(dir, { recursive: true });
    };
    const stop = async () => {
      server.child.kill("SIGTERM");
      await server.closed;
    };
    return { ...server, dir, client, lose, stop };
  };
  const current = async (): Promise<Current | undefined> => {
    const reply = await fetch(`${s3.endpoint}/${s3.bucket}/copy/current`);
    return reply.ok ? ((await reply.json()) as Current) : undefined;
  };
  const swaps = () =>
    s3.puts.filter(({ key, status }) => key === "copy/current" && status === 200).length;
  /** Holds the first PUT that `which` names until `release`, and resolves `arrived` when it comes. */
  const hold = (which: (path: string, nth: number) => boolean) => {
    const held = Promise.withResolvers<void>();
    const arrived = Promise.withResolvers<void>();
    let nth = 0;
    let found = false;
    s3.onPut(async (path) => {
      if (found || !which(path, ++nth)) return;
      found = true;
      arrived.resolve();
      await held.promise;
    });
    const release = () => {
      s3.onPut(undefined);
      held.resolve();
    };
    return { arrived: arrived.promise, release };
  };
  return { s3, serve, current, swaps, hold };
}

const ids = async (client: GroveIndexClient) =>
  (await client.list({ limit: 1000 })).documents.map(({ id }) => id).sort();

const refused = async (work: Promise<unknown>) => {
  const error = await work.then(
    () => undefined,
    (error) => error,
  );
  assert.ok(error instanceof GroveIndexError, "the write was refused");
  return error;
};

test("a save changes `current` once, and is answered and shown by a search only then", {
  timeout,
}, async (t) => {
  const { s3, serve, swaps, hold } = await place(t);
  const server = await serve();
  await server.client.put(note("a"));

  let before = swaps();
  const swap = hold((path) => path.endsWith("/current"));
  let answered = false;
  const saving = server.client.put(note("b")).then(() => {
    answered = true;
  });
  await swap.arrived;
  // The disk has the save. No search shows it, and searches go on.
  assert.deepEqual(await ids(server.client), ["a"]);
  assert.equal(await server.client.get({ id: "b" }), null);
  assert.equal((await server.client.find({ words: "lantern" })).hits.length, 1);
  const sending = await server.client.status();
  assert.equal(sending.documents, 1);
  assert.equal(sending.copy?.publishing, true);
  assert.equal(answered, false);
  swap.release();
  await saving;
  assert.equal((await server.client.status()).copy?.publishing, false);
  assert.deepEqual(await ids(server.client), ["a", "b"]);
  assert.equal(swaps(), before + 1);
  // A search reads the folder, and asks the bucket nothing.
  const asked = s3.requests.length;
  for (let i = 0; i < 50; i++)
    assert.equal((await server.client.find({ words: "lantern" })).hits.length, 2);
  assert.equal(s3.requests.length, asked);

  // A removal and a patch: one change each, and no job to ask about.
  before = swaps();
  assert.deepEqual(await server.client.remove(["a"]).then(({ removed, job }) => [removed, job]), [
    1,
    undefined,
  ]);
  assert.equal(swaps(), before + 1);
  assert.deepEqual(await ids(server.client), ["b"]);

  // A job is in the copy when it is answered, and done once the copy has its documents.
  before = swaps();
  const { job } = await server.client.submit({ documents: note("queued") });
  assert.ok(swaps() > before);
  assert.equal((await waitForJob(server.client, job)).outcome, "committed");
  await server.lose();
  const next = await serve();
  assert.deepEqual(await ids(next.client), ["b", "queued"]);
  assert.equal((await next.client.job(job)).outcome, "committed");
  await next.stop();
});

test("a job makes at most two requests to the bucket for each short document, and a search after it none", {
  timeout,
}, async (t) => {
  const { s3, serve } = await place(t);
  const server = await serve();
  await server.client.put(note("first"));
  // Counts until the server has been silent for two seconds, so the upkeep after the job is in it.
  const silent = async () => {
    for (let last = -1; last !== s3.requests.length; await sleep(2_000)) last = s3.requests.length;
    return s3.requests.length;
  };
  const before = await silent();
  const documents = Array.from({ length: 100 }, (_, i) => note(`short-${i}`));
  const { job } = await server.client.submit({ documents });
  assert.equal((await waitForJob(server.client, job)).committed, documents.length);
  const after = await silent();
  t.diagnostic(`${after - before} requests for ${documents.length} documents`);
  assert.ok(after - before <= 2 * documents.length, `${after - before} requests`);
  for (let i = 0; i < 20; i++)
    assert.equal((await server.client.find({ words: "lantern", limit: 5 })).hits.length, 5);
  assert.equal(s3.requests.length, after);
  await server.stop();
});

test("a server lost at any point of a save loses nothing it has answered", {
  timeout,
}, async (t) => {
  const { s3, serve, current, hold } = await place(t);
  let server = await serve();
  const answered: string[] = [];
  const save = async (id: string) => {
    await server.client.put(note(id));
    answered.push(id);
  };
  await save("first");
  // How many files a save sends to the bucket, `current` last.
  const sent = s3.puts.length;
  await save("second");
  const files = s3.puts.length - sent;
  assert.ok(files >= 2);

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

  // Before each file of the save reaches the bucket, the change of `current` included.
  for (let nth = 1; nth <= files; nth++) {
    const id = `lost-${nth}`;
    const point = hold((_, n) => n === nth);
    const saving = server.client.put(note(id)).catch(() => {});
    await point.arrived;
    await lost(id, false);
    point.release();
    await saving;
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
}, async (t) => {
  const { s3, serve } = await place(t);
  const server = await serve();
  await server.client.put(note("answered"));

  s3.silent(true);
  const saving = refused(server.client.put(note("doubtful")));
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

test("searches go on while the first save with a new field waits for its copy", {
  timeout,
}, async (t) => {
  const { serve, hold } = await place(t);
  const old = await serve();
  await old.client.put(note("a"));
  await old.stop();

  const server = await serve(["--config", await configFile({ fields: { topic: "string" } })]);
  const swap = hold((path) => path.endsWith("/current"));
  const saving = server.client.put({ ...note("b"), fields: { topic: "light" } });
  await swap.arrived;
  assert.deepEqual(await ids(server.client), ["a"]);
  const query = {
    words: "lantern",
    filter: [{ field: "topic", op: "=" as const, value: "light" }],
  };
  assert.equal((await server.client.find(query)).hits.length, 0);
  swap.release();
  await saving;
  assert.deepEqual(
    (await server.client.find(query)).hits.map(({ id }) => id),
    ["b"],
  );
});

test("a server whose copy another took over confirms nothing more", { timeout }, async (t) => {
  const { serve, hold } = await place(t);
  const old = await serve();
  await old.client.put(note("a"));

  // It stalls in a save, and another server starts meanwhile: that one changes `current` first.
  const swap = hold((path) => path.endsWith("/current"));
  const late = refused(old.client.put(note("late")));
  await swap.arrived;
  const next = await serve();
  assert.deepEqual(await ids(next.client), ["a"]);
  await next.client.put(note("b"));

  // It wakes: its change of `current` is refused, and so is the save.
  swap.release();
  assert.equal((await late).code, "store_locked");
  assert.equal((await refused(old.client.put(note("later")))).code, "store_locked");
  assert.equal((await refused(old.client.remove(["a"]))).code, "store_locked");
  assert.equal((await old.client.status()).copy?.writer, false);
  assert.equal((await fetch(`${old.url}/writez`)).status, 503);
  await old.stop();

  // Nothing of the new one was deleted by the old.
  await next.client.put(note("c"));
  await next.lose();
  const third = await serve();
  assert.deepEqual(await ids(third.client), ["a", "b", "c"]);
  await third.stop();
});

const noSignal = process.platform === "win32" && "Windows has no SIGUSR2 to tell a server with";

test("a follower takes the copy over when told: no search fails, and no answered save is lost", {
  timeout,
  skip: noSignal,
}, async (t) => {
  const { s3, serve } = await place(t);
  const old = await serve();
  await old.client.put(["a", "b"].map(note));

  const next = await serve(["--follow"]);
  const writes = async () => (await fetch(`${next.url}/writez`)).status === 200;
  assert.equal(await writes(), false);
  assert.equal((await refused(next.client.put(note("x")))).code, "store_locked");

  // Searches of the new server all the while, and saves to the old one until it is refused.
  let searching = true;
  const failed: unknown[] = [];
  let searches = 0;
  const search = (async () => {
    while (searching) {
      const found = await next.client.find({ words: "lantern", limit: 100 }).catch((error) => {
        failed.push(error);
      });
      if (found) assert.ok(found.hits.length >= 2);
      searches++;
    }
  })();
  const answered = ["a", "b"];
  const saves = (async () => {
    for (let i = 0; ; i++) {
      try {
        await old.client.put(note(`old-${i}`));
        answered.push(`old-${i}`);
      } catch (error) {
        return error as GroveIndexError;
      }
    }
  })();

  await sleep(500);
  // A takeover that fails for want of the bucket leaves it following.
  const failedOnce = new Promise<void>((resolve) => {
    next.child.stderr?.on("data", (chunk) => {
      if (String(chunk).includes("not taken over")) resolve();
    });
  });
  s3.down(true);
  next.child.kill("SIGUSR2");
  await failedOnce;
  s3.down(false);
  assert.equal(await writes(), false);
  const followed = (await ids(next.client)).length;
  await until(async () => (await ids(next.client)).length > followed);

  next.child.kill("SIGUSR2");
  // Its status says that it sends while it takes the copy over.
  const sending: unknown[] = [];
  await until(async () => {
    sending.push((await next.client.status()).copy?.publishing);
    return writes();
  });
  assert.ok(sending.includes(true));
  assert.equal((await saves).code, "store_locked");
  await next.client.put(note("new"));
  searching = false;
  await search;
  assert.deepEqual(failed, []);
  assert.ok(searches > 0);
  // The one save that was refused can have reached the copy just before the takeover.
  const refusedId = `old-${answered.length - 2}`;
  const held = await ids(next.client);
  assert.deepEqual(
    held.filter((id) => id !== refusedId),
    [...answered, "new"].sort(),
  );
  await old.stop();

  // The new writer's copy holds it all.
  await next.lose();
  const third = await serve();
  assert.deepEqual(await ids(third.client), held);
  await third.stop();
});

test("a server starts again on its folder, also one that a killed start left half restored", {
  timeout,
}, async (t) => {
  const { serve } = await place(t);
  const first = await serve();
  await first.client.put(["a", "b"].map(note));
  first.child.kill("SIGKILL");
  await first.closed;

  const again = await serve([], first.dir);
  assert.deepEqual(await ids(again.client), ["a", "b"]);
  await again.client.put(note("c"));
  again.child.kill("SIGKILL");
  await again.closed;

  // What a start that is killed while it restores leaves: no ledger yet, and not every file.
  for (const name of await readdir(first.dir))
    if (name.startsWith("ledger.db")) await rm(join(first.dir, name));
  const tables = (await readdir(first.dir)).filter((name) => name.endsWith(".lance"));
  await rm(join(first.dir, tables[0]!, "data"), { recursive: true });
  const third = await serve([], first.dir);
  assert.deepEqual(await ids(third.client), ["a", "b", "c"]);
  await third.client.put(note("d"));
  assert.deepEqual(await ids(third.client), ["a", "b", "c", "d"]);
  await third.stop();
});

test("a server on another place for the index is one of its own beside the first, and goes back to an older index", {
  timeout,
}, async (t) => {
  const { serve } = await place(t);
  const old = await serve();
  await old.client.put(note("a"));

  // An update that moves the index: the new server follows nothing, and writes from its start.
  const moved = await serve([], undefined, "copy-2");
  assert.equal((await fetch(`${moved.url}/writez`)).status, 200);
  if (!noSignal) moved.child.kill("SIGUSR2");
  await moved.client.put(note("new"));
  assert.deepEqual(await ids(moved.client), ["new"]);
  // The old one answers and takes saves until it is stopped, into its own place.
  await old.client.put(note("b"));
  assert.deepEqual(await ids(old.client), ["a", "b"]);
  await old.stop();
  await moved.client.put(note("newer"));
  await moved.lose();

  // Going back: a server on the first place holds the index as the old one left it.
  const back = await serve();
  assert.deepEqual(await ids(back.client), ["a", "b"]);
  await back.client.put(note("c"));
  await back.stop();
  const again = await serve([], undefined, "copy-2");
  assert.deepEqual(await ids(again.client), ["new", "newer"]);
  await again.stop();
});

test("a start never replaces a folder's index with another one", { timeout }, async (t) => {
  const { serve, current, hold } = await place(t);
  /** The folder's documents, as a server without a copy answers them. */
  const onDisk = async (dir: string) => {
    const server = await serveProcess(t, ["--index", dir], {});
    const held = await ids(new GroveIndexClient({ url: server.url, key: bearer }));
    server.child.kill("SIGTERM");
    await server.closed;
    return held;
  };
  const another = /another index/;

  // Its documents were answered without a copy. Its first publish is still on its way when
  // another index takes the place, so it is refused.
  const dir = await tempDir("saved-in-copy");
  cleanupLast(t, dir);
  const alone = await serveProcess(t, ["--index", dir], {});
  await new GroveIndexClient({ url: alone.url, key: bearer }).put(note("own"));
  alone.child.kill("SIGTERM");
  await alone.closed;
  const swap = hold((path) => path.endsWith("/current"));
  const first = serve([], dir).catch((error) => error);
  await swap.arrived;
  const other = await serve();
  await other.client.put(note("other"));
  await other.stop();
  swap.release();
  assert.ok((await first) instanceof Error);
  const before = await current();
  await assert.rejects(serve([], dir), another);
  assert.deepEqual(await current(), before);
  assert.deepEqual(await onDisk(dir), ["own"]);

  // One that has published to another place is not replaced either.
  const elsewhere = await serve([], dir, "copy-2");
  await elsewhere.client.put(note("more"));
  elsewhere.child.kill("SIGKILL");
  await elsewhere.closed;
  await assert.rejects(serve([], dir), another);
  assert.deepEqual(await current(), before);
  assert.deepEqual(await onDisk(dir), ["more", "own"]);

  // A folder that lost the same race with nothing in it does take the other index over.
  const empty = await tempDir("saved-in-copy");
  cleanupLast(t, empty);
  const lost = new Ledger(empty);
  lost.mark("index", "of nothing");
  lost.mark("sending", "refused");
  lost.close();
  const taken = await serve([], empty);
  assert.deepEqual(await ids(taken.client), ["other"]);
  await taken.stop();

  // Killed after its first publish landed and before the folder knew: the copy is its own.
  const ledger = new Ledger(dir);
  ledger.mark("sending", ledger.marks().landed);
  ledger.mark("landed", undefined);
  ledger.close();
  const again = await serve([], dir, "copy-2");
  assert.deepEqual(await ids(again.client), ["more", "own"]);
  await again.stop();
});

test("a copy that needs what this version does not know of is refused, and left as it is", {
  timeout,
}, async (t) => {
  const { s3, serve, current } = await place(t);
  const server = await serve();
  await server.client.put(note("a"));
  await server.stop();
  const newer = { ...(await current())!, needs: ["another rule"] };
  const at = `${s3.endpoint}/${s3.bucket}/copy/current`;
  assert.equal((await fetch(at, { method: "PUT", body: JSON.stringify(newer) })).status, 200);
  // On an empty folder, on the folder that wrote it, and beside its writer.
  for (const [flags, dir] of [[[]], [[], server.dir], [["--follow"]]] as [string[], string?][])
    await assert.rejects(serve(flags, dir), /needs another rule/);
  assert.deepEqual(await current(), newer);
});

test("saves made together share a change of `current`", {
  timeout,
}, async (t) => {
  const s3 = await startConditionalS3(t);
  const dir = await tempDir("saved-in-copy");
  cleanupLast(t, dir);
  const { url } = await serveEnv(t, {
    GROVEINDEX_EMBEDDER: "scripted",
    GROVEINDEX_PORT: "0",
    GROVEINDEX_INDEX: dir,
    GROVEINDEX_COPY: `s3://${s3.bucket}/copy`,
    GROVEINDEX_COPY_ENDPOINT: s3.endpoint,
    GROVEINDEX_SAVED_IN_COPY: "true",
    GROVEINDEX_CONFIG_JSON: JSON.stringify({ keys }),
    AWS_ACCESS_KEY_ID: s3.credentials.accessKeyId,
    AWS_SECRET_ACCESS_KEY: s3.credentials.secretAccessKey,
    AWS_SESSION_TOKEN: undefined,
  });
  const client = new GroveIndexClient({ url, key: bearer, retries: 0 });
  await client.put(note("a"));

  // Four saves while a change of `current` is under way: they wait in turn, and share the next.
  const swaps = () =>
    s3.puts.filter(({ key, status }) => key === "copy/current" && status === 200).length;
  const before = swaps();
  const arrived = Promise.withResolvers<void>();
  const held = Promise.withResolvers<void>();
  // Each one: a change that gets no answer in five seconds is sent again.
  s3.onPut(async (path) => {
    if (!path.endsWith("/current")) return;
    arrived.resolve();
    await held.promise;
  });
  const one = client.put(note("b"));
  await arrived.promise;
  const more = ["c", "d", "e", "f"].map((id) => client.put(note(id)));
  await until(async () => (await client.status()).copy?.lacking === 5);
  held.resolve();
  await Promise.all([one, ...more]);
  s3.onPut(undefined);
  assert.equal(swaps(), before + 2);
  assert.deepEqual(await ids(client), ["a", "b", "c", "d", "e", "f"]);
});

test("a reset is in the copy with the save after it, also on a follower that took the copy over, and a save the copy does not confirm in time is refused", {
  timeout,
}, async (t) => {
  const s3 = await startConditionalS3(t);
  const copy = {
    uri: `s3://${s3.bucket}/copy`,
    options: { endpoint: s3.endpoint },
    credentialsEnv: { accessKeyId: "KEY", secretAccessKey: "SECRET" },
    env: { KEY: s3.credentials.accessKeyId, SECRET: s3.credentials.secretAccessKey },
    savedInCopy: true,
  };
  const embedder = new ScriptedEmbedder();
  const open = async (store: (dir: string) => object, readOnly = false) => {
    const dir = await tempDir("saved-in-copy");
    cleanupLast(t, dir);
    const index = (await openIndex({
      backend: "local",
      dir,
      store: store(dir),
      embedder,
      fields: {},
      readOnly,
    } as Parameters<typeof openIndex>[0])) as LocalIndex;
    return { dir, index, store: (index as unknown as { store: LanceStore }).store };
  };
  const found = async (index: LocalIndex) =>
    (await index.find({ words: "lantern", limit: 50 })).hits.map(({ id }) => id).sort();

  // The save after a reset is answered once the copy has the new tables, and a search shows it.
  const first = await open((dir) => ({ dir, copy }));
  await first.index.put(["a", "b"].map(note));

  // A job is not done before a search shows its documents: here the copy has them, and the
  // search does not yet.
  const embedding = Promise.withResolvers<void>();
  const embed = Promise.withResolvers<void>();
  const texts = embedder.embedTexts.bind(embedder);
  embedder.embedTexts = async (given) => {
    if (given.some((text) => text.includes("late"))) {
      embedding.resolve();
      await embed.promise;
    }
    return texts(given);
  };
  const jobs = await first.index.jobs();
  const { job } = await first.index.submit({ documents: note("late") });
  await embedding.promise;
  const showing = Promise.withResolvers<void>();
  const go = Promise.withResolvers<void>();
  t.after(() => go.resolve());
  const view = first.store.copy as unknown as { show: (copy: unknown) => void };
  const show = view.show;
  view.show = async (copy) => {
    view.show = show;
    showing.resolve();
    await go.promise;
    view.show(copy);
  };
  embedder.embedTexts = texts;
  embed.resolve();
  await showing.promise;
  assert.equal((await jobs.known(job))?.outcome, "running");
  assert.deepEqual(await found(first.index), ["a", "b"]);
  go.resolve();
  assert.equal((await jobs.wait(job)).outcome, "committed");
  assert.deepEqual(await found(first.index), ["a", "b", "late"]);
  await first.index.remove(["late"]);
  await first.store.reset({ keepVectors: false });
  await first.index.put(note("c"));
  assert.deepEqual(await found(first.index), ["c"]);

  // A follower of it goes on after another reset, takes the copy over, and resets itself.
  const dir = await tempDir("saved-in-copy");
  cleanupLast(t, dir);
  let following: LocalIndex | undefined;
  const follower = await Follower.start(
    dir,
    copy,
    () => {},
    () => void following?.reopen(),
  );
  t.after(() => follower.close());
  following = (await openIndex({
    backend: "local",
    dir,
    store: { dir },
    embedder,
    fields: {},
    readOnly: true,
  })) as LocalIndex;
  const next = following;
  t.after(() => next.close());
  await first.store.reset({ keepVectors: false });
  await first.index.put(note("d"));
  // A search can fail while the tables change; the last answer is shown if it never ends.
  let seen: unknown;
  await until(async () => {
    seen = await found(next).catch((error) => error);
    return String(seen) === "d";
  }, 20_000).catch(() => assert.fail(`the follower holds ${seen}`));
  await first.index.close();

  await follower.takeOver();
  await next.becomeWriter(copy);
  await next.put(note("e"));
  assert.deepEqual(await found(next), ["d", "e"]);
  await (next as unknown as { store: LanceStore }).store.reset({ keepVectors: false });
  await next.put(note("f"));
  assert.deepEqual(await found(next), ["f"]);
  await next.close();

  // A new server on an empty disk holds what the last answer confirmed.
  const last = await open((at) => ({ dir: at, copy }));
  t.after(() => last.index.close());
  assert.deepEqual(await found(last.index), ["f"]);

  // The bucket is away for longer than a save waits: the save is refused, and sent again.
  s3.down(true);
  const late = await refused(last.index.put(note("g")));
  assert.equal(late.code, "unavailable");
  assert.match(late.message, /may still be kept/);
  assert.deepEqual(await found(last.index), ["f"]);
  s3.down(false);
  await last.index.put(note("g"));
  await last.index.remove(["f"]);
  assert.deepEqual(await found(last.index), ["g"]);
});

test("an index opens its tables again while searches read them", { timeout }, async (t) => {
  const dir = await tempDir("saved-in-copy");
  cleanupLast(t, dir);
  const index = (await openIndex({
    backend: "local",
    dir,
    embedder: new ScriptedEmbedder(),
    fields: {},
  })) as LocalIndex;
  t.after(() => index.close());
  await index.put(note("a"));
  let reading = true;
  const searches = [1, 2, 3, 4].map(async () => {
    while (reading) {
      const { hits } = await index.find({ words: "lantern", limit: 50 });
      assert.deepEqual(
        hits.map(({ id }) => id),
        ["a"],
      );
    }
  });
  try {
    for (let n = 0; n < 50; n++) {
      index.reopen();
      await sleep(2);
    }
  } finally {
    reading = false;
  }
  await Promise.all(searches);
});

test("an index is reset while searches read its tables", { timeout }, async (t) => {
  const dir = await tempDir("saved-in-copy");
  cleanupLast(t, dir);
  const index = (await openIndex({
    backend: "local",
    dir,
    embedder: new ScriptedEmbedder(),
    fields: {},
  })) as LocalIndex;
  t.after(() => index.close());
  const { store } = index as unknown as { store: LanceStore };
  let reading = true;
  // A search that reads a table while it is dropped can fail; the reset itself never does.
  const searches = Array.from({ length: 16 }, async () => {
    while (reading) await index.find({ words: "lantern", limit: 50 }).catch(() => {});
  });
  try {
    for (let n = 0; n < 6; n++) {
      await index.put(note("a"));
      await store.reset({ keepVectors: false });
    }
  } finally {
    reading = false;
  }
  await Promise.all(searches);
  await index.put(note("b"));
  assert.deepEqual(
    (await index.find({ words: "lantern", limit: 50 })).hits.map(({ id }) => id),
    ["b"],
  );
});

test("a table that a search was opening when the tables were replaced is not kept", {
  timeout,
}, async (t) => {
  const dir = await tempDir("saved-in-copy");
  cleanupLast(t, dir);
  const embedder = new ScriptedEmbedder();
  const open = async () =>
    (await openIndex({ backend: "local", dir, embedder, fields: {} })) as LocalIndex;
  const writer = await open();
  await writer.put(note("a"));
  await writer.close();
  const index = await open();
  t.after(() => index.close());
  const store = (index as unknown as { store: LanceStore }).store as unknown as {
    openTable(name: string): Promise<unknown>;
    missing(table: unknown): Promise<string[]>;
    layout: { rowsName: string };
  };
  const { missing } = store;
  const opening = Promise.withResolvers<void>();
  const go = Promise.withResolvers<void>();
  store.missing = async function (table) {
    opening.resolve();
    await go.promise;
    return missing.call(this, table);
  };
  const { rowsName } = store.layout;
  const before = store.openTable(rowsName);
  await opening.promise;
  index.reopen();
  go.resolve();
  assert.notEqual(await store.openTable(rowsName), await before);
});

test("a bucket that holds an index of an older version is refused", { timeout }, async (t) => {
  const { s3, serve } = await place(t);
  const lease = `${s3.endpoint}/${s3.bucket}/copy/_groveindex/lease.json`;
  assert.equal((await fetch(lease, { method: "PUT", body: "{}" })).status, 200);
  await assert.rejects(serve(), /older version.*\n?.*Build the index again/s);
});
