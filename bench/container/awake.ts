/**
 * That a deployed server is always on: it stays up without requests, comes back by itself after its
 * process is killed, is replaced by a deploy, and is not started in a fast loop when it cannot start.
 */
import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import type { GroveIndexClient } from "../../src/client.ts";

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

export interface Awake {
  /** A client with a write key that tries nothing again. */
  client: GroveIndexClient;
  kill: () => Promise<void>;
  state: () => Promise<State>;
  /** Where the Container runs, what it has, and `server up <n> s`. */
  machine: () => Promise<string>;
  /** Waits until the server has loaded its models and indexes. */
  ready: () => Promise<unknown>;
  /** Deploys again with these variables over the ones before. */
  update: (vars: Record<string, unknown>) => Promise<void>;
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

/** Waits for the start that no request asks for. A cron trigger can take 15 minutes to be in force. */
export async function started(state: Awake["state"], log: Awake["log"]): Promise<void> {
  const deployed = Date.now();
  for (;;) {
    // The bench's Worker answers a little after its deploy.
    const now = await state().catch(() => undefined);
    if (now?.running) {
      log(`Started without a request, ${seconds(now.at - deployed)} after the deploy ended.`);
      return;
    }
    if (Date.now() - deployed > 20 * 60_000) throw new Error("No cron trigger started it.");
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

  let killed = Date.now();
  await o.kill();
  await sleep(90_000);
  let now = await o.state();
  assert.ok(now.running && now.restarts === before.restarts + 1, JSON.stringify(now));
  await finds("quillon", "note");
  assert.equal(
    (await client.status()).server?.restarts,
    now.restarts,
    "its status does not count it",
  );
  log(
    `Killed, and left alone for 90 s: started again after ${seconds(now.at - killed)}. ${await came()} A search then worked, and its status says ${now.restarts} restart.`,
  );

  for (let kill = 0; kill < 3; kill++) {
    killed = Date.now();
    await o.kill();
    const { restarts } = now;
    const back = await asked(o, async () => (await o.state()).restarts > restarts);
    now = await o.state();
    log(
      `Killed under requests: started again after ${seconds(now.at - killed)}, no answer for ${seconds(back.gap)}. Errors: ${listed(back.errors)}. ${await came()}`,
    );
    await sleep(20_000);
  }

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

  let { at } = now;
  await o.update({ SERVER_SIZE: size, GROVEINDEX_STOP_TIMEOUT: "10000" });
  const deployed = Date.now();
  const replaced = await asked(o, async () => (await o.state()).at > at);
  now = await o.state();
  assert.equal(now.restarts, before.restarts + 4, "a deploy was counted as a restart");
  log(
    `Deployed again with the size in numbers: replaced ${seconds(now.at - deployed)} after the deploy ended, no answer for ${seconds(replaced.gap)}. Errors: ${listed(replaced.errors)}. ${await came()} The Container: ${await o.machine()}.`,
  );
  await o.ready();
  const loaded = Date.now();
  await finds("windmill", "table");
  log(
    `Its first search, once it was ready ${seconds(loaded - now.at)} after its start, took ${seconds(Date.now() - loaded)}.`,
  );

  await o.update({ GROVEINDEX_BODY_LIMIT: "wrong" });
  const broken: number[] = [];
  for (const until = Date.now() + 5 * 60_000; Date.now() < until; await sleep(1_000)) {
    client.status().catch(() => {});
    ({ at } = await o.state());
    if (at > now.at && at !== broken.at(-1)) broken.push(at);
  }
  const gaps = broken.slice(1).map((start, i) => Math.round((start - broken[i]!) / 1000));
  log(`Unable to start for 5 minutes, under requests: ${broken.length} starts, ${gaps} s apart.`);
  assert.ok(broken.length > 3 && broken.length < 12, "the starts are not spaced");

  await o.update({ GROVEINDEX_BODY_LIMIT: "" });
  const { restarts: failed } = await o.state();
  const repaired = Date.now();
  await asked(o, async () => true);
  const answered = Date.now();
  await finds("quillon", "note");
  const first = Date.now();
  await finds("windmill", "table");
  const second = Date.now();
  await o.ready();
  const loadedAgain = Date.now();
  now = await o.state();
  log(
    `Repaired: started ${seconds(now.at - repaired)} after the deploy ended, answered after ${seconds(answered - repaired)}. The first search took ${seconds(first - answered)}, the second ${seconds(second - first)}. It was ready within ${seconds(loadedAgain - now.at)} of its start. Restarts ${failed} before, ${now.restarts} after. ${await came()}`,
  );
}
