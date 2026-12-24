/**
 * Proves the copy of a folder index on a real R2 bucket made for the run, and times it.
 *
 * `node bench/container/bucket-copy.ts prepare` creates the bucket in western North America and
 * writes its settings to `$GITHUB_ENV`. `run` checks what the local bucket of the tests cannot show,
 * kills a publishing process, and prints the times. `remove` aborts every unfinished upload, deletes
 * every object and deletes the bucket. Nothing prints a key or the account.
 */
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { appendFile, mkdir, mkdtemp, truncate, writeFile } from "node:fs/promises";
import http from "node:http";
import https from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import {
  AbortMultipartUploadCommand,
  CompleteMultipartUploadCommand,
  CreateMultipartUploadCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListMultipartUploadsCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
  UploadPartCommand,
} from "@aws-sdk/client-s3";
import { type Bucket, BucketCopy, restore } from "../../src/bucket-copy.ts";
import { Ledger } from "../../src/ledger.ts";
import { prepare } from "./account.ts";
import { everyFeature, stateOf } from "../../test/helpers/copied-folder.ts";

const API = "https://api.cloudflare.com/client/v4";
const format = 1;
const [mode, ...rest] = process.argv.slice(2);
const env = (name: string) => {
  const value = process.env[name];
  if (!value) throw new Error(`Set ${name}`);
  return value;
};

async function cloudflare(path: string, method = "GET", body?: unknown) {
  const response = await fetch(`${API}/accounts/${env("CLOUDFLARE_ACCOUNT_ID")}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${env("CLOUDFLARE_API_TOKEN")}`,
      "content-type": "application/json",
    },
    ...(body !== undefined && { body: JSON.stringify(body) }),
  });
  const answer = (await response.json().catch(() => ({}))) as {
    result?: { id?: string; location?: string };
  };
  return { status: response.status, ...answer.result };
}

/** How many connections the clients have opened. */
let connections = 0;
const counting = <T extends http.Agent>(agent: T) => {
  const connect = agent.createConnection.bind(agent);
  agent.createConnection = (...args: Parameters<typeof connect>) => {
    connections++;
    return connect(...args);
  };
  return agent;
};
const agents = {
  httpAgent: counting(new http.Agent({ keepAlive: true, maxSockets: 50 })),
  httpsAgent: counting(new https.Agent({ keepAlive: true, maxSockets: 50 })),
};
// The default client: a body read from disk gets the checksum the client appends, and a download
// is checked against the checksum the bucket returns.
const client = () =>
  new S3Client({
    endpoint: env("GROVEINDEX_TEST_ENDPOINT"),
    region: "auto",
    forcePathStyle: true,
    requestHandler: agents,
  });
const all = (prefix = "") => ({ Bucket: env("GROVEINDEX_TEST_BUCKET"), Prefix: prefix });

async function keys(s3: S3Client, prefix = ""): Promise<string[]> {
  const found: string[] = [];
  for (let ContinuationToken: string | undefined, more = true; more; ) {
    const page = await s3.send(new ListObjectsV2Command({ ...all(prefix), ContinuationToken }));
    found.push(...(page.Contents ?? []).map(({ Key }) => Key!));
    ContinuationToken = page.NextContinuationToken;
    more = !!page.IsTruncated;
  }
  return found;
}

const unfinished = async (s3: S3Client, prefix = "") =>
  (await s3.send(new ListMultipartUploadsCommand(all(prefix)))).Uploads ?? [];

const bucketAt = (s3: S3Client, prefix: string): Bucket => ({
  client: s3,
  target: (key) => ({ Bucket: env("GROVEINDEX_TEST_BUCKET"), Key: `${prefix}/${key}` }),
});

const timed = async <T>(work: () => Promise<T>) => {
  const began = performance.now();
  const value = await work();
  return { value, ms: Math.round(performance.now() - began) };
};
const median = (values: number[]) => values.sort((a, b) => a - b)[Math.floor(values.length / 2)]!;
const status = (error: unknown) =>
  (error as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode;
const refused = async (work: Promise<unknown>) =>
  work.then(
    () => false,
    (error) => status(error) === 412,
  );

if (mode === "prepare") {
  // The bench's account step knows the token's S3 credentials. With no image named it embeds nothing.
  const { AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY } = await prepare({
    ...process.env,
    IMAGES: "",
  });
  const name = `groveindex-copy-${env("GITHUB_RUN_ID")}-${env("GITHUB_RUN_ATTEMPT")}`;
  const made = await cloudflare("/r2/buckets", "POST", { name, locationHint: "wnam" });
  if (made.status !== 200) throw new Error(`Creating the bucket failed with ${made.status}`);
  for (const value of [AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY])
    console.log(`::add-mask::${value}`);
  const settings = {
    GROVEINDEX_TEST_BUCKET: name,
    GROVEINDEX_TEST_ENDPOINT: `https://${env("CLOUDFLARE_ACCOUNT_ID")}.r2.cloudflarestorage.com`,
    GROVEINDEX_TEST_PREFIX: "tests",
    AWS_ACCESS_KEY_ID,
    AWS_SECRET_ACCESS_KEY,
  };
  const lines = Object.entries(settings).map(([key, value]) => `${key}=${value}\n`);
  await appendFile(env("GITHUB_ENV"), lines.join(""));
  console.log(`The bucket for this run is in ${made.location ?? "an unknown place"}`);
} else if (mode === "remove") {
  const s3 = client();
  const Bucket = env("GROVEINDEX_TEST_BUCKET");
  let aborted = 0;
  for (let uploads = await unfinished(s3); uploads.length; uploads = await unfinished(s3))
    for (const { Key, UploadId } of uploads) {
      await s3.send(new AbortMultipartUploadCommand({ Bucket, Key, UploadId }));
      aborted++;
    }
  const found = await keys(s3);
  for (const Key of found) await s3.send(new DeleteObjectCommand({ Bucket, Key }));
  const left = [(await keys(s3)).length, (await unfinished(s3)).length];
  const gone = await cloudflare(`/r2/buckets/${env("GROVEINDEX_TEST_BUCKET")}`, "DELETE");
  console.log(
    `aborted ${aborted} uploads, deleted ${found.length} objects, left ${left}; deleting the bucket answered ${gone.status}`,
  );
  if (left.some(Boolean) || gone.status !== 200) process.exit(1);
} else if (mode === "publish") {
  // The process that is killed: it publishes the folder it is given and never gets to the end.
  const [dir, prefix] = rest as [string, string];
  const copy = await BucketCopy.open({
    dir,
    ledger: new Ledger(dir),
    bucket: bucketAt(client(), prefix),
    format,
  });
  await copy.publish();
  console.log("published");
  process.exit(0);
} else if (mode === "recording") {
  // Thirty minutes of sound as a client sends it: 180 windows of ten seconds, over HTTP to a server
  // on this machine. Once to a server with no copy, once to one whose saves wait for the bucket.
  const { GroveIndexClient, waitForJob } = await import("../../src/client.ts");
  const { createKey } = await import("../../src/keys.ts");
  const { sha256Hex } = await import("../../src/source.ts");
  const { syncSource } = await import("../../src/sync-source.ts");
  const WINDOWS = 180;
  const BYTES = 960_044;
  const s3 = client();
  const key = createKey({ scope: "write", label: "bench" });
  const window = (i: number) => {
    const bytes = Buffer.alloc(BYTES, i);
    bytes.write(`window ${i} of the recording`);
    return new Uint8Array(bytes);
  };
  const source = {
    list: async () => [{ id: "recording", uri: "recording", path: "recording", version: "1" }],
    load: async () => ({
      bytes: new Uint8Array(),
      sha256: sha256Hex("recording"),
      views: Array.from({ length: WINDOWS }, (_, i) => ({
        view: `w${i}`,
        kind: "image" as const,
        sha256: sha256Hex(window(i)),
        size: BYTES,
        read: async () => window(i),
      })),
    }),
  };
  const send = async (prefix?: string) => {
    const dir = await mkdtemp(join(tmpdir(), "recording-"));
    const config = join(dir, "server.json");
    await writeFile(config, JSON.stringify({ keys: [key.entry] }));
    const index = join(dir, "index");
    const copy = prefix
      ? [
          ...["--copy", `s3://${env("GROVEINDEX_TEST_BUCKET")}/${prefix}`],
          ...["--copy-endpoint", env("GROVEINDEX_TEST_ENDPOINT"), "--copy-region", "auto"],
          "--saved-in-copy",
        ]
      : [];
    const server = spawn(
      process.execPath,
      [
        ...["src/cli.ts", "serve", "--index", index, "--config", config, "--port", "0", "--json"],
        ...["--embedder", "scripted", ...copy],
      ],
      { stdio: ["ignore", "pipe", "inherit"] },
    );
    try {
      const [line] = (await once(server.stdout, "data")) as [Buffer];
      const { url } = JSON.parse(line.toString().split("\n", 1)[0]!) as { url: string };
      const index = new GroveIndexClient({ url, key: key.secret });
      const parts = () => (prefix ? keys(s3, `${prefix}/queue/`) : Promise.resolve([]));
      const sent = await timed(() => syncSource(index, source, { wait: false }));
      const there = (await parts()).length;
      const [job] = "jobs" in sent.value ? sent.value.jobs : [];
      const done = await timed(() => waitForJob(index, job!));
      for (let left = there; prefix && left > 0; left = (await parts()).length)
        await new Promise((resolve) => setTimeout(resolve, 500));
      return { ms: sent.ms, there, outcome: done.value.outcome, jobMs: done.ms };
    } finally {
      server.kill("SIGTERM");
      await once(server, "close");
    }
  };
  const alone = await send();
  const copied = await send(`recording-${randomUUID()}`);
  const megabytes = Math.round((WINDOWS * BYTES) / 1e6);
  const lines = [
    "## A recording of 30 minutes over HTTP, with its parts in R2",
    "",
    `${WINDOWS} windows, ${megabytes} MB, from a client to a server on the GitHub runner.`,
    "",
    "| | No copy | Saves wait for the copy |",
    "| --- | --- | --- |",
    `| From the first part until the job is answered | ${alone.ms} ms | ${copied.ms} ms |`,
    `| Files under \`queue/\` in the bucket then: the parts and the queue file | | ${copied.there} |`,
    `| The job then took, and ended | ${alone.jobMs} ms, ${alone.outcome} | ${copied.jobMs} ms, ${copied.outcome} |`,
    "| Files under `queue/` once the job was done | | 0 |",
  ];
  console.log(lines.join("\n"));
  if (process.env.GITHUB_STEP_SUMMARY)
    await appendFile(process.env.GITHUB_STEP_SUMMARY, `${lines.join("\n")}\n`);
  if (alone.outcome !== "committed" || copied.outcome !== "committed") process.exit(1);
  process.exit(0);
} else {
  const s3 = client();
  const rows: string[] = [];
  const check = (what: string, holds: boolean, note = "") => {
    rows.push(`| ${what} | ${holds ? "yes" : "**no**"} | ${note} |`);
    if (!holds) process.exitCode = 1;
  };
  const Bucket = env("GROVEINDEX_TEST_BUCKET");

  // A client whose downloads arrive with one bit changed, for the files `damage` picks.
  let damage = (_path: string) => true;
  const damaging = client();
  const plain = damaging.config.requestHandler;
  const damaged = Object.create(plain) as typeof plain;
  damaged.handle = async (request, options) => {
    const sent = await plain.handle(request, options);
    if (request.method === "GET" && sent.response.statusCode === 200 && damage(request.path)) {
      const body = sent.response.body as Readable;
      sent.response.body = Readable.from(
        (async function* () {
          let first = true;
          for await (const chunk of body) {
            if (first) chunk[0] ^= 1;
            first = false;
            yield chunk;
          }
        })(),
      );
    }
    return sent;
  };
  damaging.config.requestHandler = damaged;

  // `current`: create only if absent, replace only if unchanged, each with one winner of a race.
  {
    const Key = `raw/${randomUUID()}/current`;
    const put = (Body: string, condition: object) =>
      client().send(new PutObjectCommand({ Bucket, Key, Body, ...condition }));
    const creates = await Promise.allSettled(
      Array.from({ length: 10 }, (_, i) => put(`create ${i}`, { IfNoneMatch: "*" })),
    );
    const won = creates.filter((r) => r.status === "fulfilled");
    check("Ten racing creates of `current` have one winner", won.length === 1);
    const tag = (won[0] as PromiseFulfilledResult<{ ETag?: string }>).value.ETag;
    const swaps = await Promise.allSettled(
      Array.from({ length: 10 }, (_, i) => put(`swap ${i}`, { IfMatch: tag })),
    );
    check(
      "Ten racing replacements under one tag have one winner",
      swaps.filter((r) => r.status === "fulfilled").length === 1,
    );
    check(
      "A replacement under the old tag is refused",
      await refused(put("late", { IfMatch: tag })),
    );
  }

  // A multipart upload completed only if the name is free.
  {
    const Key = `raw/${randomUUID()}/large`;
    const part = Buffer.alloc(5 * 2 ** 20, 1);
    const upload = async () => {
      const { UploadId } = await s3.send(new CreateMultipartUploadCommand({ Bucket, Key }));
      const Parts = [];
      for (const PartNumber of [1, 2]) {
        const sent = await s3.send(
          new UploadPartCommand({ Bucket, Key, UploadId, PartNumber, Body: part }),
        );
        Parts.push({ ETag: sent.ETag, PartNumber });
      }
      return new CompleteMultipartUploadCommand({
        Bucket,
        Key,
        UploadId,
        MultipartUpload: { Parts },
        IfNoneMatch: "*",
      });
    };
    const [first, second] = [await upload(), await upload()];
    await s3.send(first);
    check(
      "A multipart upload is not completed over a name that is taken",
      await refused(s3.send(second)),
    );
    const open = (await unfinished(s3, Key)).length;
    check("The refused upload is ended by the bucket", open === 0, `${open} left open`);

    // Checksums: what the bucket returns for an object sent in one request and for one sent in
    // parts, and whether the client refuses a download that does not match.
    const One = `raw/${randomUUID()}/one`;
    await s3.send(new PutObjectCommand({ Bucket, Key: One, Body: part }));
    const kinds = async (key: string) => {
      const head = await s3.send(
        new HeadObjectCommand({ Bucket, Key: key, ChecksumMode: "ENABLED" }),
      );
      const found = Object.entries(head)
        .filter(([name, value]) => /^Checksum(CRC|SHA)/.test(name) && value)
        .map(
          ([name, value]) =>
            `${name.slice(8)}${/-\d+$/.test(String(value)) ? " of the parts" : ""}`,
        );
      return found.join(", ") || "none";
    };
    const refusedDamage = async (key: string) =>
      (await damaging.send(new GetObjectCommand({ Bucket, Key: key })))
        .Body!.transformToByteArray()
        .then(
          () => false,
          () => true,
        );
    const [one, parts] = [await kinds(One), await kinds(Key)];
    check(
      "The bucket returns a checksum for an object sent in one request, and the client refuses a download that does not match it",
      one !== "none" && (await refusedDamage(One)),
      one,
    );
    rows.push(`| For an object sent in parts the bucket returns | ${parts} | |`);
  }

  // A listing shows a write at once, and a delete at once.
  {
    const prefix = `raw/${randomUUID()}/`;
    let seen = 0;
    let gone = 0;
    for (let i = 0; i < 20; i++) {
      const Key = `${prefix}${i}`;
      await s3.send(new PutObjectCommand({ Bucket, Key, Body: "x" }));
      if ((await keys(s3, prefix)).includes(Key)) seen++;
      await s3.send(new DeleteObjectCommand({ Bucket, Key }));
      if (!(await keys(s3, prefix)).includes(Key)) gone++;
    }
    check("A listing right after a write shows it", seen === 20, `${seen} of 20`);
    check("A listing right after a delete lacks it", gone === 20, `${gone} of 20`);
  }

  // A folder with a file large enough to go up in parts, read from disk by the default client.
  const dir = await mkdtemp(join(tmpdir(), "copy-proof-"));
  const table = await everyFeature(dir);
  await mkdir(join(dir, "queue"));
  await writeFile(join(dir, "queue/large"), "the documents of a large request");
  await truncate(join(dir, "queue/large"), 200 * 2 ** 20);
  let ledger = new Ledger(dir);
  const save = async (n: number) => {
    await table.add([{ id: `s${n}`, text: `saved ${n}`, vec: Array(16).fill(n / 100) }]);
    const documents = [{ id: `s${n}`, kind: "put" as const }];
    ledger.queue({
      job: `save-${n}`,
      collection: "notes",
      documents,
      ...(n === 0 && { file: "queue/large" }),
    });
  };
  await save(0);
  ledger.close();

  // One real kill: a separate process publishes, and is killed while its files go up.
  const prefix = `killed/${randomUUID()}`;
  const child = spawn(process.execPath, [import.meta.filename, "publish", dir, prefix], {
    stdio: "inherit",
  });
  const exited = once(child, "exit");
  let alive = true;
  void exited.then(() => (alive = false));
  let seenBefore = 0;
  while (alive) {
    seenBefore = (await keys(s3, `${prefix}/`)).filter((key) => !key.includes("/probe/")).length;
    if (seenBefore >= 3) break;
  }
  child.kill("SIGKILL");
  const [, signal] = await exited;
  const names = await keys(s3, `${prefix}/`);
  check(
    "A publishing process was killed with SIGKILL before its swap",
    signal === "SIGKILL" && !names.includes(`${prefix}/current`),
    `${seenBefore} files up, ${(await unfinished(s3, `${prefix}/`)).length} uploads unfinished`,
  );
  ledger = new Ledger(dir);
  check("Its mark is the one being sent", "sending" in ledger.marks() && !ledger.marks().landed);
  const bucket = bucketAt(s3, prefix);
  const copy = await BucketCopy.open({ dir, ledger, bucket, format });
  // What the process holds while files go up, a large one among them, 16 at a time.
  let peak = 0;
  const sampler = setInterval(() => {
    peak = Math.max(peak, process.memoryUsage().rss);
  }, 20);
  const before = process.memoryUsage().rss;
  const first = await timed(() => copy.publish());
  clearInterval(sampler);
  await copy.deleted();
  await copy.tidy();
  check(
    "The next program completes the publish, and its tidy leaves no unfinished upload",
    (await unfinished(s3, `${prefix}/`)).length === 0,
  );
  const whole = await mkdtemp(join(tmpdir(), "copy-restored-"));
  const restored = await timed(() => restore(bucket, whole, { format }));
  const files = (await keys(s3, `${prefix}/`)).length;
  check(
    "A restore gives the folder back",
    JSON.stringify(await stateOf(whole)) === JSON.stringify(await stateOf(dir)),
  );

  // The client checks no checksum of an object sent in parts, so the restore does.
  damage = (path) => path.endsWith("queue/large");
  const harmed = await mkdtemp(join(tmpdir(), "copy-damaged-"));
  const why = await restore(bucketAt(damaging, prefix), harmed, { format }).then(
    () => "it answered",
    (error: Error) => error.message,
  );
  check(
    "A restore refuses a file sent in parts whose download does not match the bucket's checksum",
    /checksum/.test(why),
    why.replace(/ of .* does/, " does"),
  );

  // Times, as the runner sees them: it is not beside the bucket.
  const saves: number[] = [];
  const opened: number[] = [];
  for (let n = 1; n <= 10; n++) {
    await save(n);
    const before = connections;
    saves.push((await timed(() => copy.publish())).ms);
    opened.push(connections - before);
    // The deletes come after the answer; they are over before the next save is timed.
    await copy.deleted();
  }
  const again = await mkdtemp(join(tmpdir(), "copy-restored-"));
  const small = await timed(() => restore(bucket, again, { format }));
  check(
    "A restore after ten saves gives the folder back",
    JSON.stringify(await stateOf(again)) === JSON.stringify(await stateOf(dir)),
  );
  copy.close();
  ledger.close();
  table.close();

  const lines = [
    "## The copy of a folder index on R2",
    "",
    "| Check | Holds | |",
    "| --- | --- | --- |",
    ...rows,
    "",
    "| Time, from the GitHub runner | |",
    "| --- | --- |",
    `| A publish after one save, median of 10 | ${median([...saves])} ms (${Math.min(...saves)} to ${Math.max(...saves)}) |`,
    `| New connections in each of those publishes | ${opened.join(", ")} |`,
    `| The publish after the kill, ${files} files with one of 200 MiB | ${first.ms} ms |`,
    `| Memory of the process before that publish, and its peak during it | ${Math.round(before / 2 ** 20)} MiB, ${Math.round(peak / 2 ** 20)} MiB |`,
    `| A restore of those files | ${restored.ms} ms |`,
    `| A restore after ten more saves | ${small.ms} ms |`,
  ];
  console.log(lines.join("\n"));
  if (process.env.GITHUB_STEP_SUMMARY)
    await appendFile(process.env.GITHUB_STEP_SUMMARY, `${lines.join("\n")}\n`);
}
