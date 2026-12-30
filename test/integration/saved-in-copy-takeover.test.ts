import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { GroveIndexError } from "../../src/errors.ts";
import { Follower } from "../../src/folder-copy.ts";
import type { LanceStore } from "../../src/lance-store.ts";
import type { LocalIndex } from "../../src/local.ts";
import { openIndex } from "../../src/open-index.ts";
import { ScriptedEmbedder } from "../../src/scripted.ts";
import { noBucket, throughBucket } from "../helpers/bucket.ts";
import { confirmationClock } from "../helpers/confirmation-clock.ts";
import { cleanupLast, tempDir } from "../helpers/fixture.ts";
import { ids, note, place, refused } from "../helpers/saved-in-copy.ts";
import { until } from "../helpers/until.ts";

const timeout = 600_000;

test("a second server on the folder of a running one is refused, and the running one goes on", {
  timeout,
  skip: noBucket,
}, async (t) => {
  const { serve, current } = await place(t);
  const server = await serve();
  await server.client.put(note("a"));
  const { mark } = (await current())!;
  await assert.rejects(serve([], server.dir), /program has the index folder .* open/);
  const { mark: after } = (await current())!;
  await server.client.put(note("b"));
  assert.equal(after, mark);
  assert.deepEqual(await ids(server.client), ["a", "b"]);

  // A killed server holds nothing: the next one starts on its folder at once.
  server.child.kill("SIGKILL");
  await server.closed;
  const next = await serve([], server.dir);
  await next.client.put(note("c"));
  assert.deepEqual(await ids(next.client), ["a", "b", "c"]);
  await next.stop();
});

const noSignal = process.platform === "win32" && "Windows has no SIGUSR2 to tell a server with";

test("a follower takes the copy over when told: no search fails, and no answered save is lost", {
  timeout,
  skip: noSignal || noBucket,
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
  // Also when the test fails: a search that a stopped server refuses at once would go on for ever.
  t.after(() => {
    searching = false;
  });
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

test("a reset is in the copy with the save after it, also on a follower that took the copy over, and a save the copy does not confirm in time is refused", {
  timeout,
  skip: noBucket,
}, async (t) => {
  const s3 = await throughBucket(t);
  const copy = {
    uri: `${s3.root}/copy`,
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
  // Every publish waits here, also one of the upkeep that ends first.
  view.show = async (copy) => {
    showing.resolve();
    await go.promise;
    show.call(view, copy);
  };
  embedder.embedTexts = texts;
  embed.resolve();
  await showing.promise;
  assert.equal((await jobs.known(job))?.outcome, "running");
  assert.deepEqual(await found(first.index), ["a", "b"]);
  view.show = show;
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

  // A writer that saves before every try to take the copy over ends that call, and stays the writer.
  let tries = 0;
  let saving = false;
  s3.onPut(async (path) => {
    if (saving || !path.endsWith("/current")) return;
    saving = true;
    await first.index.put({ id: "busy", markdown: `${++tries} saves about a lantern` });
    saving = false;
  });
  assert.equal((await refused(follower.takeOver())).code, "store_locked");
  s3.onPut(undefined);
  assert.equal(tries, 20);
  await first.index.close();

  await follower.takeOver();
  await next.becomeWriter(copy);
  await next.put(note("e"));
  assert.deepEqual(await found(next), ["busy", "d", "e"]);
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
  const pending = confirmationClock(last.store.copy!);
  const before = s3.requests.length;
  const savingAgain = refused(last.index.put(note("g")));
  await until(async () => pending.size > 0 && s3.requests.length > before);
  const [timer, delay] = [...pending][0]!;
  assert.ok(delay > 0 && delay <= 45_000);
  timer.abort();
  const late = await savingAgain;
  assert.equal(late.code, "unavailable");
  assert.match(late.message, /may still be kept/);
  assert.deepEqual(await found(last.index), ["f"]);
  s3.down(false);
  await last.index.put(note("g"));
  await last.index.remove(["f"]);
  assert.deepEqual(await found(last.index), ["g"]);
});
