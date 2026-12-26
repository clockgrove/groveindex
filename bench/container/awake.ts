/**
 * That a deployed server is always on: it stays up without requests, comes back by itself after its
 * process is killed, and is replaced by an update without a gap, or not at all when the new one
 * cannot start.
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import type { GroveIndexClient } from "../../src/client.ts";
import { percentile } from "../metrics.ts";

/** What the template's Durable Object keeps of the last start, and whether the Container runs. */
export interface State {
  running: boolean;
  /** When the memory of the Durable Object began. */
  born: number;
  /** How often its alarm ran. */
  looks: number;
  at: number;
  quick: number;
  restarts: number;
}

/** What the template's router keeps. */
export interface Route {
  serving: string;
  version: string;
  update?: object;
  stop?: string;
  failed?: object;
}

export interface Awake {
  /** A client with a write key that tries nothing again. */
  client: GroveIndexClient;
  kill: () => Promise<void>;
  /** The slot that serves. */
  state: () => Promise<State>;
  slot: (slot: string) => Promise<State>;
  route: () => Promise<Route>;
  /** Ends the router's memory. */
  lose: () => Promise<void>;
  /** Where the Container runs, what it has, and `server up <n> s`. */
  machine: () => Promise<string>;
  /** Waits until the server has loaded its models and indexes. */
  ready: () => Promise<unknown>;
  /** Deploys again with these variables over the ones before, and with an image of its own. */
  update: (vars: Record<string, unknown>, image?: string) => Promise<void>;
  /** The area the bucket is in. */
  bucket: string;
  log: (line: string) => void;
}

const seconds = (ms: number) => `${(ms / 1000).toFixed(1)} s`;

/** Asks for the status until `done`, and gives the longest time between two answers. */
async function asked(o: Awake, done: () => Promise<boolean>, limitMs = 5 * 60_000) {
  const start = Date.now();
  let last = start;
  let gap = 0;
  const errors = new Map<string, number>();
  for (;;) {
    try {
      await o.client.status();
      gap = Math.max(gap, Date.now() - last);
      last = Date.now();
      if (await done()) return { gap, errors };
    } catch (error) {
      const code = String((error as { code?: string }).code ?? error);
      errors.set(code, (errors.get(code) ?? 0) + 1);
    }
    if (Date.now() - start > limitMs)
      throw new Error(`Not done: ${listed(errors)}. ${JSON.stringify(await o.state())}`);
    await sleep(250);
  }
}

const listed = (errors: Map<string, number>) =>
  [...errors].map(([code, times]) => `${times} ${code}`).join(", ") || "none";

/** Waits for the start that no request asks for. A cron trigger took 16 minutes to be in force, and once more than 20. */
export async function started(state: Awake["state"], log: Awake["log"]): Promise<void> {
  const deployed = Date.now();
  let last = "";
  for (;;) {
    // The bench's Worker answers a little after its deploy.
    const now = await state().catch((error: unknown) => {
      const failed = `The last look failed: ${error}`;
      if (failed !== last) log(failed);
      last = failed;
    });
    if (now) last = `The last look: ${JSON.stringify(now)}`;
    if (now?.running) {
      log(`Started without a request, ${seconds(now.at - deployed)} after the deploy ended.`);
      return;
    }
    if (Date.now() - deployed > 40 * 60_000) throw new Error(`No cron trigger started it. ${last}`);
    await sleep(5_000);
  }
}

/** `size` is the deployed one in numbers. */
export async function awake(o: Awake, quietMinutes: number, size: object): Promise<void> {
  const { client, log } = o;
  await client.put([
    { id: "note", markdown: "# Harbour\n\nThe quillon ferry leaves at dusk." },
    { id: "table", bytes: btoa("name,place\nwindmill,harbour\n"), mediaType: "text/csv" },
  ]);
  const finds = async (words: string, id: string) => {
    const { hits } = await client.find({ words, mode: "keyword" });
    assert.equal(hits[0]?.id, id);
  };
  await finds("windmill", "table");
  log("A note and a file were put and found.");
  /** Where the server says it runs, which Cloudflare chooses at each start. */
  const place = async () => {
    const { server } = await client.status();
    const wanted = server?.wantedRegion ? `, not in ${server.wantedRegion} as asked` : "";
    const beside = server?.region?.toLowerCase() === o.bucket.toLowerCase();
    return `Placed in ${server?.region ?? "unknown"}, ${server?.location ?? "unknown"}${wanted}, ${beside ? "" : "NOT "}in the area of its bucket`;
  };
  log(`The bucket: ${o.bucket}. The Container: ${await o.machine()}. ${await place()}.`);

  const before = await o.state();
  await sleep(quietMinutes * 60_000);
  const after = await o.state();
  const looks = after.looks - before.looks;
  const { looks: _, born: __, ...stayed } = before;
  assert.partialDeepStrictEqual(after, stayed, "it did not stay up");
  assert.ok(looks >= quietMinutes - 1, `its alarm ran ${looks} times`);
  /** The age of the server's process, by its own machine. */
  const age = async () => Number(/server up (\d+) s/.exec(await o.machine())?.[1]);
  /**
   * How long Cloudflare took from the start it was asked for to the server's process, which it spends
   * on a place and the image. What comes after is the server's own start.
   */
  const came = async () => {
    const { at } = await o.state();
    const took = (Date.now() - at) / 1000 - (await age());
    return `Its process ran about ${Math.max(0, took).toFixed(0)} s after that. ${await place()}.`;
  };
  const up = await age();
  assert.ok(up >= quietMinutes * 60, `its process is ${up} s old`);
  await finds("quillon", "note");
  log(
    `No request for ${quietMinutes} minutes: the same process still ran, ${up} s old, and the alarm looked ${looks} times.`,
  );

  /** Searches until one is answered, and gives when that was. */
  const first = async () => {
    for (const start = Date.now(); ; await sleep(250))
      try {
        await client.find({ words: "quillon" });
        return Date.now();
      } catch (error) {
        if (Date.now() - start > 5 * 60_000) throw error;
      }
  };

  let killed = Date.now();
  await o.kill();
  await sleep(90_000);
  let now = await o.state();
  assert.ok(now.running && now.restarts === before.restarts + 1, JSON.stringify(now));
  const begun = Date.now();
  await client.find({ words: "quillon" });
  const search = Date.now() - begun;
  await finds("quillon", "note");
  assert.equal(
    (await client.status()).server?.restarts,
    now.restarts,
    "its status does not count it",
  );
  log(
    `Killed, and left alone for 90 s: started again after ${seconds(now.at - killed)}. ${await came()} Its first search then took ${search} ms, and its status says ${now.restarts} restart.`,
  );

  const searched: number[] = [];
  for (let kill = 0; kill < 5; kill++) {
    killed = Date.now();
    await o.kill();
    const { restarts } = now;
    const [back] = await Promise.all([
      asked(o, async () => (await o.state()).restarts > restarts),
      first().then((at) => searched.push(at - killed)),
    ]);
    now = await o.state();
    log(
      `Killed under requests: started again after ${seconds(now.at - killed)}, no answer for ${seconds(back.gap)}. Errors: ${listed(back.errors)}. ${await came()}`,
    );
    await sleep(20_000);
  }
  log(
    `Five kills: the first search was answered after ${seconds(percentile(searched, 0.5))}, at worst ${seconds(Math.max(...searched))}.`,
  );

  const same = { at: now.at, age: await age(), read: Date.now(), born: now.born };
  await o.update({});
  await sleep(3 * 60_000);
  now = await o.state();
  assert.notEqual(now.born, same.born, "the deploy did not begin the object anew");
  assert.equal(now.at, same.at, "a deploy that changed nothing replaced the server");
  const older = (await age()) - same.age;
  const passed = (Date.now() - same.read) / 1000;
  assert.ok(Math.abs(older - passed) < 10, `its process is ${older} s older after ${passed} s`);
  log(
    `Deployed again with nothing changed, and left alone for 3 minutes: a new object, the same process, ${same.age + older} s old.`,
  );

  await updated(o, size);
}

/**
 * Uses the server as its callers do, and records how long each search and save waited. Saves go to a
 * note each, so that none may be missing afterwards.
 */
function using({ client }: Awake) {
  const seen = { slowest: 0, searches: 0, saves: 0, unsaved: 0 };
  const failed = new Map<string, number>();
  const fails = (what: string, error: unknown) => {
    const why = `${what} ${(error as { code?: string }).code ?? error}`;
    failed.set(why, (failed.get(why) ?? 0) + 1);
  };
  const saved: string[] = [];
  let on = true;
  const loop = async (pauseMs: number, act: () => Promise<void>) => {
    while (on) {
      await act();
      await sleep(pauseMs);
    }
  };
  const searching = loop(100, async () => {
    const start = Date.now();
    try {
      const { hits } = await client.find({ words: "quillon", mode: "keyword" });
      assert.equal(hits[0]?.id, "note");
      seen.searches++;
    } catch (error) {
      fails("search", error);
    }
    seen.slowest = Math.max(seen.slowest, Date.now() - start);
  });
  let last = Date.now();
  const saving = loop(1_000, async () => {
    const id = `saved-${randomUUID()}`;
    try {
      await client.put({ id, markdown: `# Kept\n\nA line of ${id}.` });
      saved.push(id);
      seen.saves++;
      seen.unsaved = Math.max(seen.unsaved, Date.now() - last);
      last = Date.now();
    } catch (error) {
      fails("save", error);
    }
  });
  return async () => {
    on = false;
    await Promise.all([searching, saving]);
    for (const id of saved) assert.ok(await client.get({ id }), "a save is missing");
    await client.remove(saved);
    const text = `${seen.searches} searches, the slowest ${seconds(seen.slowest)}; ${seen.saves} saves, all kept, at most ${seconds(seen.unsaved)} between two. Failed: ${listed(failed)}.`;
    return { text, searchesFailed: [...failed.keys()].filter((why) => why.startsWith("search")) };
  };
}

/** An update, one whose server never gets ready, and one that repairs it. */
async function updated(o: Awake, size: object): Promise<void> {
  const { log } = o;
  const until = async (done: (route: Route) => boolean, limitMs: number, each?: () => unknown) => {
    for (const start = Date.now(); ; await sleep(2_000)) {
      // The object can be reset by the deploy or by the bench.
      const route = await o.route().catch(() => undefined);
      if (route && done(route)) return route;
      if (Date.now() - start > limitMs) throw new Error(`Not updated: ${JSON.stringify(route)}`);
      await each?.();
    }
  };
  const over = (from: Route) => (route: Route) =>
    route.serving !== from.serving && !route.update && !route.stop;

  const first = await o.route();
  let ended = using(o);
  await sleep(10_000);
  await o.update({ SERVER_SIZE: size, GROVEINDEX_STOP_TIMEOUT: "10000" }, "2");
  let deployed = Date.now();
  let lost = 0;
  const second = await until(over(first), 5 * 60_000, async () => {
    await o.lose();
    lost++;
    await sleep(3_000);
  });
  const took = Date.now() - deployed;
  await sleep(20_000);
  const { text, searchesFailed } = await ended();
  log(
    `Updated to another image and size in ${seconds(took)}, while the router was lost ${lost} times: ${text} The Container: ${await o.machine()}.`,
  );
  assert.deepEqual(searchesFailed, []);
  assert.equal((await o.slot(first.serving)).running, false, "the old server still runs");
  const { restarts } = await o.state();
  assert.equal(restarts, 0);

  ended = using(o);
  await o.update({ GROVEINDEX_BODY_LIMIT: "wrong" }, "3");
  deployed = Date.now();
  await until((route) => route.update !== undefined, 5 * 60_000);
  await sleep(60_000);
  const before = await ended();
  assert.deepEqual(before.searchesFailed, []);
  const killed = Date.now();
  await o.kill();
  const back = await asked(o, async () => (await o.state()).restarts > restarts);
  log(
    `The next update cannot start. After a minute of it: ${before.text} Then the old server was killed: started again after ${seconds((await o.state()).at - killed)} with its own image and settings, no answer for ${seconds(back.gap)}.`,
  );
  const starts = new Set<number>();
  const failed = await until(
    (route) => route.failed !== undefined && !route.stop,
    15 * 60_000,
    async () => {
      const { at, running } = await o.slot(first.serving);
      if (running) starts.add(at);
    },
  );
  assert.equal(failed.serving, second.serving);
  assert.equal(failed.version, second.version);
  assert.equal((await o.slot(first.serving)).running, false, "the new server still runs");
  assert.ok(starts.size < 25, "the starts are not spaced");
  // The router tells the slot with its next look.
  await sleep(70_000);
  const { server } = await o.client.status();
  assert.ok(server?.failedUpdate, "the status does not say so");
  log(
    `Given up ${seconds(Date.parse(server.failedUpdate) - deployed)} after the deploy, after at least ${starts.size} starts. The old server serves, the other is stopped, and the status says: ${JSON.stringify(server)}.`,
  );

  ended = using(o);
  await o.update({ GROVEINDEX_BODY_LIMIT: "" });
  deployed = Date.now();
  await until(over(failed), 5 * 60_000);
  const repaired = Date.now() - deployed;
  await sleep(20_000);
  const last = await ended();
  log(`Repaired by the next deploy in ${seconds(repaired)}: ${last.text}`);
  assert.deepEqual(last.searchesFailed, []);
  assert.equal((await o.client.status()).server?.failedUpdate, undefined);
}
