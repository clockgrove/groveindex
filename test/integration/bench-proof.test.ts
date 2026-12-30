import assert from "node:assert/strict";
import { readdir, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { describe, test, type TestContext } from "node:test";
import { GetObjectCommand, ListObjectsV2Command, S3Client } from "@aws-sdk/client-s3";
import {
  changing,
  filtered,
  killed,
  loaded,
  removal,
  repaired,
  type Deployed,
} from "../../bench/container/proof.ts";
import {
  counted,
  growing,
  listed,
  type Sample,
  soak,
  type Stored,
  watched,
} from "../../bench/container/soak.ts";
import { GroveIndexClient, GroveIndexError } from "../../src/client.ts";
import { createKey, createMetricsKey } from "../../src/keys.ts";
import { noBucket, throughBucket } from "../helpers/bucket.ts";
import { cleanupLast, tempDir } from "../helpers/fixture.ts";
import { serveEnv } from "../helpers/serve.ts";

/** A server whose saves are in its copy in a bucket, and that starts again on an empty disk when it is killed, as a container does. */
async function deployed(t: TestContext): Promise<Deployed & { stored: () => Promise<Stored> }> {
  const { bucket, prefix, root, endpoint, region, credentials } = await throughBucket(t);
  const key = createKey({ scope: "write", label: "" });
  const metricsKey = createMetricsKey();
  const disks: string[] = [];
  const start = async () => {
    // Each start has a new, empty disk.
    disks.push(await tempDir("bench-proof"));
    cleanupLast(t, disks.at(-1)!);
    return serveEnv(t, {
      GROVEINDEX_EMBEDDER: "scripted",
      GROVEINDEX_PORT: "0",
      GROVEINDEX_INDEX: join(disks.at(-1)!, "index"),
      GROVEINDEX_COPY: `${root}/index`,
      GROVEINDEX_COPY_ENDPOINT: endpoint,
      GROVEINDEX_COPY_REGION: region,
      GROVEINDEX_SAVED_IN_COPY: "true",
      GROVEINDEX_RESTARTS: String(disks.length - 1),
      GROVEINDEX_CONFIG_JSON: JSON.stringify({
        keys: [key.entry],
        metricsKeys: [metricsKey.entry],
        fields: { group: "string" },
      }),
      AWS_ACCESS_KEY_ID: credentials.accessKeyId,
      AWS_SECRET_ACCESS_KEY: credentials.secretAccessKey,
      AWS_SESSION_TOKEN: undefined,
    });
  };
  let server = await start();
  const s3 = new S3Client({ endpoint, region, credentials, forcePathStyle: true });
  t.after(() => s3.destroy());
  return {
    client: new GroveIndexClient({
      url: "http://server",
      key: key.secret,
      fetch: (input, init) => fetch(String(input).replace("http://server", server.url), init),
    }),
    kill: async () => {
      server.child.kill("SIGKILL");
      await server.closed;
      server = await start();
    },
    damage: async () => {
      const index = join(disks.at(-1)!, "index");
      const table = (await readdir(index)).find((name) => /^documents_.*\.lance$/.test(name))!;
      const data = join(index, table, "data");
      const files = await Promise.all(
        (await readdir(data)).map(async (name) => ({
          name,
          at: (await stat(join(data, name))).mtimeMs,
        })),
      );
      const { name } = files.sort((a, b) => b.at - a.at)[0]!;
      await rm(join(data, name));
      // The platform starts a server again that ends by itself.
      const { child, closed } = server;
      void closed.then(async () => {
        if (child.exitCode === 75) server = await start();
      });
      return `${table}/data/${name}`;
    },
    stored: async () => counted(await listed(s3, bucket, prefix)),
    names: async () => {
      const page = await s3.send(
        new ListObjectsV2Command({ Bucket: bucket, Prefix: `${prefix}/` }),
      );
      return (page.Contents ?? []).map((o) => o.Key!.slice(prefix.length + 1));
    },
    read: async (name) => {
      const { Body } = await s3.send(
        new GetObjectCommand({ Bucket: bucket, Key: `${prefix}/${name}` }),
      );
      return Buffer.from(await Body!.transformToByteArray());
    },
    metrics: async () =>
      (
        await fetch(`${server.url}/metrics`, {
          headers: { authorization: `Bearer ${metricsKey.secret}` },
        })
      ).text(),
    log: (line) => t.diagnostic(line),
  };
}

// Each has a server of its own, so they run together. They take five minutes: a removal waits on purpose.
const skip =
  (!process.env.GROVEINDEX_TEST_PROOFS && "run by hand; set GROVEINDEX_TEST_PROOFS=1") || noBucket;
describe("proved through a server", { concurrency: true, timeout: 900_000, skip }, () => {
  test("a removed document leaves the bucket", { timeout: 600_000 }, async (t) => {
    t.diagnostic(await removal(await deployed(t)));
  });
  test("a filter is right while documents change", async (t) => {
    t.diagnostic(await filtered(await deployed(t), 0.3, 12));
  });
  test("a changed field is found", async (t) => {
    const { client } = await deployed(t);
    const ids = Array.from({ length: 12 }, (_, n) => `changed-${n}`);
    await client.put(ids.map((id) => ({ id, markdown: "A lantern.", fields: { group: "old" } })));
    const { visible } = await changing({ client }, ids, "group", 0.2);
    assert.equal(visible.length, 2);
  });
  test("a load says where its time went", async (t) => {
    const lines: string[] = [];
    const o = { ...(await deployed(t)), log: (line: string) => lines.push(line) };
    assert.match(await loaded(o, 70), /^Load: 70 notes/);
    assert.ok(lines.some((line) => line.includes("embed_duration_seconds")));
    const published = lines.find((line) => line.startsWith("| Publishing to the bucket"));
    assert.ok(Number(published?.split("|")[2]) > 0, published);
    for (const line of lines) t.diagnostic(line);
  });
  test("a kill loses no answered write", async (t) => {
    t.diagnostic(await killed(await deployed(t), 1));
  });
  test("a damaged index is repaired", async (t) => {
    t.diagnostic(await repaired(await deployed(t)));
  });
});

const sample = (minute: number, memory: number): Sample => ({
  ...{
    minute,
    memory,
    objects: 10,
    bytes: 10,
    tables: { documents: { versions: 10, files: 10 }, keys: { versions: 1, files: 1 } },
    find: 10,
    write: 10,
    found: 10,
    errors: 0,
    restarts: 0,
  },
  longest: { find: 1, write: 1 },
  parts: { heap_used: 1, array_buffers: 1, native: 1, files: 1 },
  cpu: 0,
  stolen: 0,
  embed: 0,
});

test("a long run names what keeps growing", () => {
  const over = (at: (minute: number) => number) =>
    growing(Array.from({ length: 240 }, (_, i) => sample(i, at(i))));
  assert.deepEqual(
    over((m) => 500 + 5 * m),
    ["memory"],
  );
  assert.deepEqual(
    over((m) => 500 + Math.min(m, 40) * 10),
    [],
    "it filled its caches, then stayed",
  );
  assert.deepEqual(
    over((m) => 500 + (m % 30) * 10),
    [],
    "it swings between clean-ups",
  );
  const filling = Array.from({ length: 240 }, (_, i) => {
    const tables = {
      documents: { versions: 10, files: 10 + i },
      keys: { versions: 1, files: 1 + i / 240 },
    };
    return { ...sample(i, 500), tables };
  });
  assert.deepEqual(growing(filling), ["files of documents"]);
});

// Five minutes in the release suite and in CI by hand, else seconds.
const [minutes, count] = process.env.GROVEINDEX_TEST_PROOFS ? [5, 500] : [0.2, 20];
test("a long run keeps the number of documents and samples the server", {
  timeout: 900_000,
  skip: noBucket,
}, async (t) => {
  const { client, metrics, stored } = await deployed(t);
  const samples = await soak({
    client,
    metrics,
    stored,
    minutes,
    documents: count,
    every: 6,
    log: (line) => t.diagnostic(line),
  });
  assert.ok(samples.length >= 2);
  for (const s of samples) {
    assert.ok(s.memory > 0);
    // Only Linux tells what a process holds outside JavaScript.
    if (process.platform === "linux") assert.ok(s.parts.native > 0);
    assert.equal(s.errors, 0);
    assert.equal(s.restarts, 0);
    const tables = Object.values(s.tables);
    assert.ok(tables.some(({ versions, files }) => versions > 0 && files > versions));
  }
  const { documents } = await client.list({ limit: 1000 });
  assert.equal(documents.length, count);
});

test("a long run stops at the first answer that says the index is damaged", async () => {
  const damaged = new GroveIndexError("store_corrupt", "The index is damaged.");
  let asked = 0;
  const fails = async () => {
    asked++;
    throw damaged;
  };
  const run = soak({
    client: {
      ...{ find: fails, put: fails, remove: fails },
      status: async () => ({}),
    } as unknown as GroveIndexClient,
    metrics: async () => "",
    stored: async () => ({ objects: 1, bytes: 1, tables: {} }),
    minutes: 0.01,
    documents: 0,
    every: 0.1,
    pause: 1,
    log: () => {},
  });
  await assert.rejects(run, damaged);
  assert.ok(asked <= 5, "each of the four searchers and the writer asks once at most");
});

test("a long run logs a failed attempt with what the server answered", async () => {
  const lines: string[] = [];
  const fetch = watched(
    async () =>
      new Response("The container is not running.", {
        status: 500,
        headers: { "Server-Timing": "embed;dur=4.0, total;dur=9.0" },
      }),
    (line) => lines.push(line),
  );
  await fetch("https://index.example.com/v1/collections/a/find");
  const { at, ms, ...logged } = JSON.parse(lines[0]!.replace("REQUEST ", ""));
  assert.ok(Date.parse(at) > 0 && ms >= 0);
  assert.deepEqual(logged, {
    ...{ kind: "search", operation: "find", status: 500, requestId: null },
    timing: "embed;dur=4.0, total;dur=9.0",
    body: "The container is not running.",
  });
});
