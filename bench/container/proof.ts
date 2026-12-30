/**
 * What a deployed server must hold to beside its speed: a removed document leaves the bucket, a
 * container killed at any moment loses no write it answered, a damaged index is repaired from its
 * copy, and a filter is right while documents change. Everything goes through the server's HTTP API, and the bucket is read beside it.
 */
import assert from "node:assert/strict";
import { randomInt, randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import type { GroveIndexClient } from "../../src/client.ts";
import { manifestFiles } from "../../src/lance-files.ts";
import { waitForJob } from "../../src/portable.ts";
import type { Save } from "./slow.ts";
import { Expected, note, untilUnlocked } from "./expected.ts";

export interface Deployed {
  /** A client with a write key. The server declares the field `group`. */
  client: GroveIndexClient;
  /** Kills the server's process at once. It starts again by itself. */
  kill: () => Promise<void>;
  /** Deletes the newest data file of the documents table from the server's disk, and names it. */
  damage: () => Promise<string>;
  /** The names of the objects in the bucket. */
  names: () => Promise<string[]>;
  read: (name: string) => Promise<Buffer>;
  metrics: () => Promise<string>;
  /**
   * The vectors the index's copy in the bucket holds for a document, one for each space that embeds it.
   * Left out with an embedder whose vectors are too plain to look for; test/integration/copy-erase.test.ts looks for
   * others.
   */
  vectors?: (id: string) => Promise<Float32Array[]>;
  /** Sends a request with this key or none, and gives the status and the error's code. */
  knock?: (path: string, key?: string) => Promise<{ status: number; code?: string }>;
  log?: (line: string) => void;
}

const seconds = (since: number) => `${((Date.now() - since) / 1000).toFixed(1)} s`;

/** The forms bytes can take in a file: as they are, and in base64 at each of its three offsets. */
const forms = (bytes: Buffer) => {
  return [
    bytes,
    ...[0, 1, 2].map((skip) => {
      const length = Math.floor((bytes.length - skip) / 3) * 3;
      return Buffer.from(bytes.subarray(skip, skip + length).toString("base64"));
    }),
  ];
};

async function holding(o: Deployed, secrets: Buffer[]): Promise<string[]> {
  const wanted = secrets.flatMap(forms);
  const found: string[] = [];
  const left = (await o.names()).values();
  await Promise.all(
    Array.from({ length: 16 }, async () => {
      for (const name of left) {
        // Housekeeping can delete an object between the list and the read.
        const bytes = await o.read(name).catch((error) => {
          if (error?.name === "NoSuchKey" || error?.code === "ENOENT") return undefined;
          throw error;
        });
        if (bytes && wanted.some((form) => bytes.includes(form))) found.push(name);
      }
    }),
  );
  return found;
}

/** Removes a document, asks until the server says that is complete, then reads every object. */
export async function removal(o: Deployed, waitMs = 15 * 60_000): Promise<string> {
  const { client } = o;
  const secret = `zebrafish${randomUUID().replaceAll("-", "")}`;
  await client.put([
    ...Array.from({ length: 30 }, (_, i) => ({
      id: `kept-${i}`,
      markdown: `An ordinary note ${i} about bridges.`,
    })),
    { id: "removed", markdown: `# Harbour\n\nA note with ${secret} in it.` },
  ]);
  const text = Buffer.from(secret);
  const vectors = await o.vectors?.("removed");
  assert.notEqual(vectors?.length, 0, "the copy holds no vector for it");
  // A part of each vector that no other holds: 16 of its numbers as LanceDB writes them.
  const numbers = (vectors ?? []).map((vector) => {
    assert.ok(new Set(vector.subarray(0, 16)).size > 8, "its vector is too plain");
    return Buffer.from(vector.buffer, vector.byteOffset).subarray(0, 64);
  });
  const secrets = [text, ...numbers];
  for (const [i, bytes] of secrets.entries())
    assert.ok(
      (await holding(o, [bytes])).length > 0,
      `the bucket never held its ${i ? "vector" : "text"}`,
    );
  const start = Date.now();
  await client.remove(["removed"]);
  const answered = seconds(start);
  const { hits } = await client.find({ words: secret, mode: "keyword" });
  assert.ok(!hits.some(({ id }) => id === "removed"), "a search finds a removed document");
  while (!(await client.status()).removal?.complete) {
    assert.ok(Date.now() - start < waitMs, "the removal did not complete");
    await sleep(2_000);
  }
  const complete = seconds(start);
  assert.deepEqual(await holding(o, secrets), [], "an object still holds the document");
  const { documents } = await client.list({ limit: 1000 });
  assert.equal(documents.filter(({ id }) => id.startsWith("kept-")).length, 30);
  return `Removal: answered after ${answered}, complete after ${complete}. No object of ${(await o.names()).length} holds its ${vectors ? "text or its vector" : "text"}.`;
}

/** The server's own samples, by name and labels. */
const samplesOf = (text: string) =>
  new Map(
    text.split("\n").flatMap((line): [string, number][] => {
      const found = /^(groveindex_\w+(?:\{[^}]*\})?) (\S+)$/.exec(line);
      return found ? [[found[1]!, Number(found[2])]] : [];
    }),
  );

/** The sums of a server's histograms, by name and labels. */
const sums = (text: string) =>
  new Map(
    [...samplesOf(text)].flatMap(([key, value]): [string, number][] => {
      const found = /^(\w+?)_(sum|count)(\{.*)?$/.exec(key);
      return found ? [[`${found[1]}${found[3] ?? ""} ${found[2]}`, value]] : [];
    }),
  );

/** What a job does, and the stages of the server's metric that say how long it took. */
const STEPS: [what: string, stages: string[]][] = [
  ["Reading and converting", ["convert"]],
  ["Embedding", ["embed"]],
  ["Writing the vector cache", ["cache"]],
  ["Commits, with their part of the cache and the ledger", ["commit"]],
  ["Waiting for the lock (the lease)", ["lock"]],
  ["Taking documents from the queue", ["queue"]],
  ["Writing the ledger, which holds the queue", ["ledger"]],
  ["Upkeep, beside it", ["upkeep"]],
  ["Publishing to the bucket, beside it", ["copy"]],
];
/** What the server does beside a job, and goes on with after it. Each is timed once it is over. */
const BESIDE = ["upkeep", "copy"];
/** Which of these the server is still at, or has yet to do. */
const unfinished = (metrics: string) => {
  const samples = samplesOf(metrics);
  return BESIDE.filter((name) => {
    const running = samples.get(`groveindex_ingest_stage_running{stage="${name}"}`);
    if (running === undefined)
      throw new Error(`The server's metrics do not say whether its ${name} is over.`);
    return running > 0;
  });
};
const stageOf = (name: string) => `groveindex_ingest_stage_duration_seconds{stage="${name}"}`;

/**
 * The table of where the time of a job went, from the server's metrics before and after it. The
 * row of a step that is not over says so, as its time is not in it.
 */
export function stepsOf(before: string, after: string, documents: number): string[] {
  const [from, to] = [sums(before), sums(after)];
  const grew = (stages: string[], kind: string) =>
    stages.reduce((sum, stage) => {
      const key = `${stageOf(stage)} ${kind}`;
      return sum + (to.get(key) ?? 0) - (from.get(key) ?? 0);
    }, 0);
  // A server without the metric would give a table of zeros.
  if (!grew(["commit"], "count"))
    throw new Error("The server's metrics name no commit of the job.");
  const open = unfinished(after);
  return [
    "| Step | Times | Seconds in all | ms for each document |",
    "| --- | ---: | ---: | ---: |",
    ...STEPS.map(([what, stages]) => {
      const total = grew(stages, "sum");
      const name = stages.some((stage) => open.includes(stage))
        ? `${what}: INCOMPLETE, one is not over`
        : what;
      return `| ${name} | ${grew(stages, "count")} | ${total.toFixed(2)} | ${((1000 * total) / documents).toFixed(1)} |`;
    }),
  ];
}

/**
 * The metrics once no upkeep and no publish has run for `stillMs`: both go on after the job. After
 * `limitMs` they are given as they are.
 */
export async function still(
  metrics: () => Promise<string>,
  stillMs: number,
  limitMs: number,
): Promise<string> {
  const beside = (text: string) => {
    const all = sums(text);
    return BESIDE.map((name) => all.get(`${stageOf(name)} count`) ?? 0).join();
  };
  const start = Date.now();
  let text = await metrics();
  for (let since = start; Date.now() - since < stillMs && Date.now() - start < limitMs; ) {
    await sleep(Math.min(2_000, stillMs));
    const now = await metrics();
    // One that is at work is timed only once it is over, however long that takes.
    if (unfinished(now).length || beside(now) !== beside(text)) since = Date.now();
    text = now;
  }
  return text;
}

/**
 * Loads short notes in one job, and says from the server's own metrics where the time went. Waits
 * for the upkeep and the publishes that the job started, up to `limitMs`: the table and the line
 * name those that are not over by then.
 */
export async function loaded(
  o: Pick<Deployed, "client" | "metrics" | "log">,
  documents = 100,
  stillMs = 20_000,
  limitMs = 15 * 60_000,
): Promise<string> {
  const { client, metrics, log = console.log } = o;
  const first = await metrics();
  const before = sums(first);
  const start = Date.now();
  const { job } = await client.submit({
    documents: Array.from({ length: documents }, (_, i) => ({
      id: `loaded-${i}`,
      // No text of `load`: its documents would find their vectors in the cache.
      markdown: `# Step ${i}\n\nA short line about a harbour, number ${i}.`,
    })),
  });
  const submitted = seconds(start);
  let status = await client.job(job);
  for (let looks = 1; status.outcome === "running"; looks++) {
    await sleep(2_000);
    status = await client.job(job);
    if (looks % 10 === 0)
      log(`Loading, ${seconds(start)}: ${status.embedded} embedded, ${status.committed} committed`);
  }
  const whole = Date.now() - start;
  assert.equal(status.outcome, "committed");
  const last = await still(metrics, stillMs, limitMs);
  const after = sums(last);
  log("");
  log(`Where the time of a job of ${documents} went. The steps overlap, so they do not add up:`);
  log("");
  for (const line of stepsOf(first, last, documents)) log(line);
  log("");
  log("| What, in the server's metrics | Times | Seconds in all | Mean ms |");
  log("| --- | ---: | ---: | ---: |");
  const spent = [...after.keys()]
    .filter((key) => key.endsWith(" sum"))
    .map((key) => {
      const name = key.slice(0, -4);
      const grew = (kind: string) =>
        (after.get(`${name} ${kind}`) ?? 0) - (before.get(`${name} ${kind}`) ?? 0);
      return { name, times: grew("count"), total: grew("sum") };
    })
    .filter(({ times, name }) => times > 0 && name.includes("_seconds"))
    .sort((a, b) => b.total - a.total);
  for (const { name, times, total } of spent.slice(0, 20))
    log(`| ${name} | ${times} | ${total.toFixed(1)} | ${((1000 * total) / times).toFixed(0)} |`);
  log("");
  const open = unfinished(last);
  const missing = open.length ? ` Incomplete: not over, and not timed: ${open.join(", ")}.` : "";
  return `Load: ${documents} notes, submitted after ${submitted}, all committed after ${(whole / 1000).toFixed(1)} s, ${Math.round(whole / documents)} ms for each.${missing}`;
}

/** Kills the server in an index build, in a merge of files, in writes at chance moments, in a patch, in an ingest job and in a removal. Its index must be new. */
export async function killed(o: Deployed, kills = 5): Promise<string> {
  const { client, log = console.log } = o;
  const expected = new Expected();
  const moments: string[] = [];
  const back: number[] = [];
  /** Sends a write until it is answered. Its first tries can reach a server that is gone. */
  const send = async (ids: string[], version: number, run: () => Promise<unknown>) => {
    const until = Date.now() + 5 * 60_000;
    for (;;) {
      try {
        return await expected.write(ids, version, () => untilUnlocked(run));
      } catch (error) {
        if (Date.now() > until) throw error;
        await sleep(1_000);
      }
    }
  };
  const put = (ids: string[], version: number) => client.put(ids.map((id) => note(id, version)));
  const recovered = async (killedAt: number) => {
    for (;;) {
      try {
        await client.status();
        break;
      } catch (error) {
        if (Date.now() - killedAt > 5 * 60_000) throw error;
        await sleep(500);
      }
    }
    await expected.check(client);
  };
  const ids = ["note-0", "note-1"];
  let version = 0;

  /**
   * Kills the server in a write, once `when` resolves. False when the write was answered before:
   * then nothing is killed, as each kill makes the next write wait for the next server.
   */
  const once = async (
    what: string,
    when: (over: () => boolean) => Promise<unknown>,
    write: () => Promise<unknown>,
    /** Whether the kill fell where it should, asked before the server writes again. */
    fell: () => Promise<boolean> = async () => true,
  ): Promise<boolean> => {
    let over = false;
    let failed: unknown;
    const writing = write()
      .catch((error) => {
        failed = error;
      })
      .finally(() => {
        over = true;
      });
    await Promise.race([when(() => over), writing]);
    if (over) {
      if (failed) throw failed;
      return false;
    }
    const killedAt = Date.now();
    await o.kill();
    await writing;
    const counts = await fell();
    if (!counts) log(`The kill in ${what} came too early or too late.`);
    else if (!failed) log(`The kill in ${what} came after the answer.`);
    await recovered(killedAt);
    const next = ++version;
    await send(ids, next, () => put(ids, next));
    await expected.check(client);
    const took = (Date.now() - killedAt) / 1000;
    if (!counts) return false;
    back.push(took);
    moments.push(what);
    log(`Killed in ${what}: nothing lost, and it wrote again after ${took.toFixed(1)} s.`);
    return true;
  };
  const until = async (
    work: (attempt: number) => Promise<boolean>,
    what: string,
    attempts = 10,
  ) => {
    for (let attempt = 0; attempt < attempts; attempt++) if (await work(attempt)) return;
    throw new Error(`No kill fell in ${what}.`);
  };
  /** Resolves when the rows have `times` new objects whose names hold `part`, or the write is over. */
  const appears = async (part: string, times = 1) => {
    const before = new Set(await o.names());
    const fresh = (name: string) =>
      name.includes(".lance/") && name.includes(part) && !before.has(name);
    return async (over: () => boolean) => {
      while (!over()) {
        const found = (await o.names()).filter(fresh);
        if (found.length >= times) return log(`New: ${found.join(" ")}`);
      }
    };
  };
  /** The copy's record, which a save changes once before it is answered. */
  const recorded = async () => {
    const name = (await o.names()).find((name) => name.endsWith("/current"));
    return name ? (await o.read(name)).toString() : "";
  };
  /** Whether a kill came after the next write was in the copy's record. */
  const upkeepCut = async () => {
    // What an earlier write left to do is over once the record stands still.
    let last = await recorded();
    for (;;) {
      await sleep(1_000);
      const now = await recorded();
      if (now === last) break;
      last = now;
    }
    return async () => (await recorded()) !== last;
  };
  /**
   * Resolves at a chance moment of a write, which uploads its files and then changes the record.
   * Each attempt looks in half the time of the one before, until the time is about the write's.
   */
  const committing = (attempt: number) => async (over: () => boolean) => {
    const until = Date.now() + randomInt(0, Math.ceil(1_500 / 2 ** attempt) + 1);
    while (!over() && Date.now() < until) await sleep(5);
  };
  // The first write builds the indexes. Later ones do it only once more than 500 rows wait.
  await until(async (attempt) => {
    const cut = await upkeepCut();
    const seen = await appears("/_indices/");
    const next = ++version;
    const some = attempt ? Array.from({ length: 60 }, (_, i) => `note-${i}`) : ids;
    const parts = attempt ? 18 : 3;
    const write = async () => {
      await expected.write(some, next, () => client.put(some.map((id) => note(id, next, parts))));
      // The server answers first and builds after it.
      await sleep(10_000);
    };
    return once("an index build", seen, write, cut);
  }, "an index build");
  // A write adds one file to the rows and is then answered. A second new one comes from a merge, which
  // goes on to write the indexes once enough rows wait. The server is killed once at each of the two
  // steps.
  for (const [what, part, times, notes, parts] of [
    ["a merge of files", "/data/", 2, 1, 3],
    ["a merge's indexes", "/_indices/", 1, 60, 170],
  ] as const)
    await until(
      async () => {
        const cut = await upkeepCut();
        const seen = await appears(part, times);
        const next = ++version;
        return once(
          what,
          seen,
          async () => {
            // A note of its own each time: a file whose rows are all replaced goes without a merge.
            const own = Array.from({ length: notes }, (_, i) => `note-${next + 100 + i}`);
            await expected.write(own, next, () =>
              client.put(own.map((id) => note(id, next, parts))),
            );
            await sleep(5_000);
          },
          cut,
        );
      },
      what,
      40,
    );
  for (let kill = 0; kill < kills; kill++)
    await until(
      (attempt) => {
        const next = ++version;
        return once("a write", committing(attempt), () =>
          expected.write(ids, next, () => put(ids, next)),
        );
      },
      "a write",
      20,
    );
  await until(
    async (attempt) => {
      const next = ++version;
      await send(ids, next, () => put(ids, next));
      return once("a patch", committing(attempt), () =>
        expected.patch(ids, next, (fields) => client.patch(ids, fields)),
      );
    },
    "a patch",
    20,
  );
  await until(
    async () => {
      const next = ++version;
      const ids = Array.from({ length: 10 }, (_, i) => `job-${next}-${i}`);
      for (const id of ids) expected.asked.set(id, new Set([1]));
      let submitted = false;
      return once(
        "an ingest job",
        async (over) => {
          while (!over() && !submitted) await sleep(10);
          await sleep(randomInt(0, 500));
        },
        async () => {
          const documents = ids.map((id) => note(id, 1));
          const { job } = await untilUnlocked(() => client.submit({ documents }));
          expected.jobs.set(job, ids);
          submitted = true;
          await waitForJob(client, job);
        },
      );
    },
    "an ingest job",
    20,
  );
  await until(async () => {
    const next = ++version;
    // Two in one file: a file whose rows are all removed goes without a list of them.
    const two = ["note-8", "note-9"];
    await send(two, next, () => put(two, next));
    const seen = await appears("/_deletions/");
    const remove = () => expected.write(["note-9"], 0, () => client.remove(["note-9"]));
    return once("a removal", seen, remove);
  }, "a removal");
  const longest = Math.max(...back);
  return `Kills: ${moments.length} (${kills} in a write, one in an index build, two in a merge, one in a patch, one in an ingest job, one in a removal). No answered write was lost. The server wrote again after ${longest.toFixed(1)} s at most.`;
}

/**
 * Deletes a data file under the running server, which must find that, end, be started again by its
 * platform and restore its index. Searches and saves go on meanwhile. The time without answers is
 * from the last search and save that were answered before to the first of the new server.
 */
export async function repaired(o: Deployed, waitMs = 10 * 60_000): Promise<string> {
  const { client, log = console.log } = o;
  const expected = new Expected();
  const ids = Array.from({ length: 20 }, (_, i) => `damaged-${i}`);
  const body = (id: string) => {
    const made = note(id, 1);
    return { ...made, markdown: `${made.markdown}\n\nA cormorant.` };
  };
  await expected.write(["damaged-gone"], 1, () => client.put(body("damaged-gone")));
  await expected.write(["damaged-gone"], 0, () => client.remove(["damaged-gone"]));
  await expected.write(ids, 1, () => client.put(ids.map(body)));
  const restarts = async () => (await client.status()).server?.restarts ?? 0;
  const before = await restarts();

  const current = (await o.names()).find((name) => name.endsWith("/current"))!;
  const place = current.slice(0, -"current".length);
  const absent = (error: { name?: string }) => {
    if (error?.name === "NoSuchKey") return undefined;
    throw error;
  };
  /** The files that a record of the copy names and the bucket lacks. */
  const lacking = async (record: string) => {
    const { tables } = JSON.parse(record) as { tables: Record<string, string> };
    const named: string[] = [];
    for (const key of Object.values(tables)) {
      const manifest = await o.read(place + key).catch(absent);
      named.push(key);
      const folder = key.slice(0, key.indexOf("/"));
      for (const { path } of manifest ? manifestFiles(manifest).files : [])
        named.push(`${folder}/${path}`);
    }
    const there = new Set(await o.names());
    return named.filter((name) => !there.has(place + name));
  };
  let over = false;
  let noted = false;
  let records = 0;
  /** Looks at each record of the copy, and for the server's note that it found the damage. */
  const watch = async () => {
    for (let last = ""; ; ) {
      const ended = over;
      noted ||= (await o.read(`${place}repair`).catch(absent)) !== undefined;
      const record = (await o.read(current)).toString();
      if (record !== last) {
        const lost = await lacking(record);
        // The files of a record that was replaced meanwhile may be deleted.
        if ((await o.read(current)).toString() === record) {
          assert.deepEqual(lost, [], "the copy's record names files that the bucket lacks");
          records++;
          last = record;
        }
      }
      if (ended) return;
      await sleep(200);
    }
  };
  const watching = watch();
  // Awaited at the end. A failure before that must not end the program.
  watching.catch(() => {});

  const start = Date.now();
  log(`Deleted ${await o.damage()} on the server's disk.`);
  let answered = Date.now();
  let without = 0;
  let asked = answered;
  try {
    for (let version = 1; !without; version++) {
      try {
        const { hits } = await client.find({ words: "cormorant", mode: "keyword", limit: 100 });
        const found = new Set(hits.map(({ id }) => id));
        assert.deepEqual(
          ids.filter((id) => !found.has(id)),
          [],
          "a search was answered without a saved document",
        );
        const live = ["damaged-live"];
        await expected.write(live, version, () => client.put(note(live[0]!, version)));
        const now = Date.now();
        if ((await restarts()) > before) without = now - answered;
        else {
          answered = now;
          // A search reads this file only when it holds one of its hits.
          if (now - asked > 60_000) {
            log(`Not found yet. Deleted ${await o.damage()} too.`);
            asked = Date.now();
          }
        }
      } catch (error) {
        if (error instanceof assert.AssertionError || Date.now() - start > waitMs) throw error;
      }
      assert.ok(Date.now() - start < waitMs, "the server did not find the damage");
      await sleep(250);
    }
    await expected.check(client);
  } finally {
    over = true;
  }
  await watching;
  assert.ok(noted, "the server started again, but not for the damage");
  assert.equal(await restarts(), before + 1, "the server started more than once");
  return `Repair: a data file was deleted on the running server, which ended, was started again and restored its index. ${(without / 1000).toFixed(1)} s without answers. No answered save was lost, the removed document stayed gone, and each of the ${records} records of the copy seen meanwhile was whole.`;
}

/**
 * Searches with a filter while documents are moved in and out of it. A search may show a document
 * that moves during it, never one that had left before it began, and never misses one that stays.
 */
export async function filtered(
  { client }: { client: Pick<GroveIndexClient, "find" | "patch" | "put"> },
  minutes = 3,
  documents = 60,
): Promise<string> {
  const id = (n: number) => `moved-${n}`;
  const body = (n: number, group: string) => ({
    id: id(n),
    markdown: `A lantern, number ${n}.`,
    fields: { group },
  });
  await client.put(Array.from({ length: documents }, (_, n) => body(n, "shown")));
  /** When each document was last known to be in and out of the filter: out from `outAt`, in from `inAt`. */
  const inAt = new Map<string, number>(Array.from({ length: documents }, (_, n) => [id(n), 0]));
  const outAt = new Map<string, number>();
  const until = Date.now() + minutes * 60_000;
  let moves = 0;
  let searches = 0;
  let during = 0;
  // A busy machine can hold up a move past the time, so it goes on until there were enough.
  const going = () => Date.now() < until || moves < 4;
  const mover = async () => {
    for (let n = 0; going(); n = (n + 7) % documents) {
      const group = outAt.has(id(n)) ? "shown" : "hidden";
      (group === "shown" ? outAt : inAt).delete(id(n));
      // By turns as a change to the field alone and as a new version of the document.
      if (moves % 2) await client.put(body(n, group));
      else await client.patch([id(n)], { group });
      (group === "shown" ? inAt : outAt).set(id(n), Date.now());
      moves++;
    }
  };
  const searcher = async () => {
    while (going()) {
      const start = Date.now();
      const left = new Map([...outAt].filter(([, at]) => at < start));
      const there = [...inAt].filter(([, at]) => at < start);
      const { hits } = await client.find({
        words: "lantern",
        mode: "keyword",
        filter: [{ field: "group", op: "=", value: "shown" }],
        limit: 100,
      });
      const found = new Set(hits.map((hit) => hit.id));
      for (const hit of hits) {
        assert.equal(hit.fields.group, "shown", `${hit.id} was returned with another value`);
        const at = left.get(hit.id);
        assert.ok(
          at === undefined || outAt.get(hit.id) !== at,
          `${hit.id} had left the filter before the search`,
        );
        if (!inAt.has(hit.id)) during++;
      }
      for (const [key, at] of there)
        if (inAt.get(key) === at) assert.ok(found.has(key), `${key} is missing`);
      searches++;
    }
  };
  await Promise.all([mover(), ...Array.from({ length: 4 }, searcher)]);
  assert.ok(moves > 3 && searches > 10, `only ${moves} moves and ${searches} searches`);
  return `Filter: ${searches} searches during ${moves} moves. None returned a document that had left before it began, or missed one that stayed. ${during} hits moved out during their search.`;
}

/**
 * Changes a field of 1% of these documents each minute, ten times a minute, and times each change
 * from its start to its answer and to the first search with a filter that finds all of it. A patch
 * that gets `unavailable` is sent again, as the answer says, and its time goes on.
 */
export async function changing(
  { client }: { client: Pick<GroveIndexClient, "find" | "patch"> },
  ids: string[],
  field: string,
  minutes: number,
  record?: (save: Save) => void,
): Promise<{ answered: number[]; visible: number[]; again: number }> {
  const size = Math.ceil(ids.length / 1000);
  const [answered, visible]: number[][] = [[], []];
  let again = 0;
  const start = Date.now();
  for (let n = 0; n < minutes * 10; n++) {
    await sleep(Math.max(0, start + n * 6_000 - Date.now()));
    // Spread over the library, as changes are.
    const step = Math.floor(ids.length / size);
    const chosen = Array.from({ length: size }, (_, i) => ids[(i * step + n) % ids.length]!);
    const value = `changed-${n}`;
    const from = Date.now();
    for (;;) {
      try {
        await client.patch(chosen, { [field]: value });
        break;
      } catch (error) {
        const { code } = error as { code?: string };
        if (code !== "unavailable" || Date.now() - from > 300_000) {
          const at = Date.now();
          record?.({ what: `Patch ${n + 1}`, at, ms: at - from, failed: true });
          throw error;
        }
        again++;
        await sleep(1_000);
      }
    }
    const done = Date.now();
    record?.({ what: `Patch ${n + 1}`, at: done, ms: done - from });
    answered!.push(done - from);
    const filter = [{ field, op: "=" as const, value }];
    for (;;) {
      const { hits } = await client.find({ filter, limit: size });
      if (hits.length === size) break;
      assert.ok(Date.now() - done < 120_000, `${value} is not found two minutes after its answer`);
    }
    visible!.push(Date.now() - from);
  }
  return { answered: answered!, visible: visible!, again };
}

/** Sends requests without a valid key: none is answered with anything else than that. */
export async function guarded(o: Required<Pick<Deployed, "knock">>) {
  const wrong = `gidx_default_${randomUUID()}_${"0".repeat(64)}`;
  let knocks = 0;
  for (const path of ["/healthz", "/readyz", "/v1/collections", "/metrics"])
    for (const key of [undefined, wrong]) {
      assert.deepEqual(await o.knock(path, key), { status: 401, code: "unauthorized" }, path);
      knocks++;
    }
  return `Keys: ${knocks} requests without a valid key got 401.`;
}
