/**
 * What a deployed server must hold to beside its speed: a removed document leaves the bucket, a
 * container killed at any moment loses no write it answered, and a filter is right while documents
 * change. Everything goes through the server's HTTP API, and the bucket is read beside it.
 */
import assert from "node:assert/strict";
import { randomInt, randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import type { GroveIndexClient } from "../../src/client.ts";
import { Expected, note, untilUnlocked } from "./expected.ts";

export interface Deployed {
  /** A client with a write key. The server declares the field `group`. */
  client: GroveIndexClient;
  /** Kills the server's process at once. It starts again by itself. */
  kill: () => Promise<void>;
  /** The names of the objects in the bucket. */
  names: () => Promise<string[]>;
  read: (name: string) => Promise<Buffer>;
  metrics: () => Promise<string>;
  /**
   * The vector the index holds for a document of one passage, read beside the server. Left out with an
   * embedder whose vectors are too plain to look for; test/erase-canary.test.ts looks for others.
   */
  vector?: (id: string) => Promise<Float32Array>;
  /** Sends a request with this key or none, and gives the status and the error's code. */
  knock?: (path: string, key?: string) => Promise<{ status: number; code?: string }>;
  /** What Cloudflare says of the container. */
  state?: () => Promise<string>;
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
  // A part of its vector that no other vector holds: 16 of its numbers as LanceDB writes them.
  const vector = await o.vector?.("removed");
  const numbers = vector && Buffer.from(vector.buffer, vector.byteOffset).subarray(0, 64);
  if (vector) assert.ok(new Set(vector.subarray(0, 16)).size > 8, "its vector is too plain");
  const secrets = numbers ? [text, numbers] : [text];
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
  return `Removal: answered after ${answered}, complete after ${complete}. No object of ${(await o.names()).length} holds its ${numbers ? "text or its vector" : "text"}.`;
}

/** The sums of a server's histograms, by name and labels. */
const sums = (text: string) =>
  new Map(
    text.split("\n").flatMap((line): [string, number][] => {
      const found = /^(groveindex_\w+?)_(sum|count)(\{[^}]*\})? (\S+)$/.exec(line);
      return found ? [[`${found[1]}${found[3] ?? ""} ${found[2]}`, Number(found[4])]] : [];
    }),
  );

/** Loads short notes in one job, and says from the server's own metrics where the time went. */
export async function loaded(o: Deployed, documents = 100): Promise<string> {
  const { client, metrics, log = console.log } = o;
  const before = sums(await metrics());
  const start = Date.now();
  const { job } = await client.submit({
    documents: Array.from({ length: documents }, (_, i) => ({
      id: `loaded-${i}`,
      markdown: `# Note ${i}\n\nA short note about a lantern, number ${i}.`,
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
  const after = sums(await metrics());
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
  return `Load: ${documents} notes, submitted after ${submitted}, all committed after ${(whole / 1000).toFixed(1)} s, ${Math.round(whole / documents)} ms for each.`;
}

/** Kills the server in an index build, in a merge of files, in writes at chance moments, in a patch and in a removal. Its index must be new. */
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
   * then nothing is killed, as each kill makes the next write wait for the lease of the server before.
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
      /(^|\/)rows_/.test(name) && name.includes(part) && !before.has(name);
    return async (over: () => boolean) => {
      while (!over()) {
        const found = (await o.names()).filter(fresh);
        if (found.length >= times) return log(`New: ${found.join(" ")}`);
      }
    };
  };
  /** The version of the rows that the server's record names, or "pending" while a write is unfinished. */
  const recorded = async () => {
    const name = (await o.names()).find((name) => name.endsWith("/checkpoint.json"));
    // The first write makes the table, as its first version.
    if (!name) return 1;
    const { versions, pending } = JSON.parse((await o.read(name)).toString()) as {
      versions: Record<string, { version: number }>;
      pending?: unknown;
    };
    const rows = Object.keys(versions).find((table) => table.startsWith("rows_"));
    return pending ? "pending" : versions[rows!]!.version;
  };
  /** Whether a kill left the next write recorded, as one more version, and the upkeep after it not. */
  const upkeepCut = async () => {
    // What an earlier write left to do is over once the record stands still.
    let last: number | "pending" = "pending";
    for (;;) {
      const now = await recorded();
      if (now !== "pending" && now === last) break;
      last = now;
      await sleep(1_000);
    }
    const written = last + 1;
    return async () => (await recorded()) === written;
  };
  const writeCut = async () => (await recorded()) === "pending";
  /** Resolves at a chance moment of a write's commit, which takes a second or two in a bucket. */
  const committing = async (over: () => boolean) => {
    while (!over() && (await recorded()) !== "pending") await sleep(20);
    await sleep(randomInt(0, 1_000));
  };
  // The first write builds the indexes. Later ones do it only once more than 1,000 rows wait.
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
  // goes on to write the indexes. The server is killed once at each of the two steps.
  for (const [what, part, times] of [
    ["a merge of files", "/data/", 2],
    ["a merge's indexes", "/_indices/", 1],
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
            const own = [`note-${next + 100}`];
            await expected.write(own, next, () => put(own, next));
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
      () => {
        const next = ++version;
        return once(
          "a write",
          committing,
          () => expected.write(ids, next, () => put(ids, next)),
          writeCut,
        );
      },
      "a write",
      20,
    );
  await until(
    async () => {
      const next = ++version;
      await send(ids, next, () => put(ids, next));
      return once(
        "a patch",
        committing,
        () => expected.patch(ids, next, (fields) => client.patch(ids, fields)),
        writeCut,
      );
    },
    "a patch",
    20,
  );
  await until(async () => {
    const next = ++version;
    // Two in one file: a file whose rows are all removed goes without a list of them.
    const two = ["note-8", "note-9"];
    await send(two, next, () => put(two, next));
    const seen = await appears("/_deletions/");
    const remove = () => expected.write(["note-9"], 0, () => client.remove(["note-9"]));
    return once("a removal", seen, remove, writeCut);
  }, "a removal");
  const longest = Math.max(...back);
  return `Kills: ${moments.length} (${kills} in a write, one in an index build, two in a merge, one in a patch, one in a removal). Each cut the work short, as the record in the bucket showed. No answered write was lost. The server wrote again after ${longest.toFixed(1)} s at most.`;
}

/**
 * Searches with a filter while documents are moved in and out of it. A search may show a document
 * that moves during it, never one that had left before it began, and never misses one that stays.
 */
export async function filtered(o: Deployed, minutes = 3, documents = 60): Promise<string> {
  const { client } = o;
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
  const mover = async () => {
    for (let n = 0; Date.now() < until; n = (n + 7) % documents) {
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
    while (Date.now() < until) {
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
 * Sends requests without a valid key all the time. The container must fall asleep all the same and stay
 * asleep, and wake for a request with a key.
 */
export async function guarded(o: Required<Pick<Deployed, "client" | "knock" | "state">>) {
  await o.client.status();
  assert.ok(!(await o.state()).startsWith("stopped"), "a request with a key wakes the container");
  const start = Date.now();
  const wrong = `gidx_default_${randomUUID()}_${"0".repeat(64)}`;
  let knocks = 0;
  let asleepAt: number | undefined;
  while (asleepAt === undefined || Date.now() - asleepAt < 2 * 60_000) {
    for (const path of ["/healthz", "/readyz", "/v1/collections", "/metrics"])
      for (const key of [undefined, wrong]) {
        assert.deepEqual(await o.knock(path, key), { status: 401, code: "unauthorized" }, path);
        knocks++;
      }
    const stopped = (await o.state()).startsWith("stopped");
    if (asleepAt !== undefined) assert.ok(stopped, "a request without a key woke the container");
    else if (stopped) asleepAt = Date.now();
    else assert.ok(Date.now() - start < 10 * 60_000, "requests without a key kept it awake");
    await sleep(3_000);
  }
  await o.client.status();
  return `Keys: ${knocks} requests without a valid key got 401. The container fell asleep after ${((asleepAt - start) / 1000).toFixed(0)} s all the same, stayed asleep for 2 minutes of them, and woke for a request with a key.`;
}
