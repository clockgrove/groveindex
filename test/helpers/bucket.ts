import { randomUUID } from "node:crypto";
import { once } from "node:events";
import {
  createServer,
  type IncomingHttpHeaders,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { Agent, request } from "node:https";
import type { TestContext } from "node:test";
import { pipeline } from "node:stream/promises";
import { setTimeout as sleep } from "node:timers/promises";
import {
  AbortMultipartUploadCommand,
  DeleteObjectsCommand,
  ListMultipartUploadsCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";

const NAMES = [
  "GROVEINDEX_TEST_BUCKET",
  "GROVEINDEX_TEST_ENDPOINT",
  "AWS_ACCESS_KEY_ID",
  "AWS_SECRET_ACCESS_KEY",
] as const;
const missing = NAMES.some((name) => !process.env[name]);

/** The `skip` of a test that needs a bucket: false where one is set. */
export const noBucket = missing && `needs a real bucket: set ${NAMES.join(", ")}`;
// Change checks run mixed files without secrets. Full CI runs must have a real bucket.
if (noBucket && process.env.GITHUB_ACTIONS && process.env.GROVEINDEX_TEST_CHANGE !== "1")
  throw new Error(`This file ${noBucket}`);

const region = "auto";
const clientOf = (endpoint: string, credentials: Credentials) =>
  new S3Client({ endpoint, region, credentials, forcePathStyle: true });
type Credentials = { accessKeyId: string; secretAccessKey: string };

/** A place of the test's own in the real bucket, emptied when the test ends. */
export function realBucket(t: TestContext) {
  const [bucket, endpoint, accessKeyId, secretAccessKey] = NAMES.map(
    (name) => process.env[name]!,
  ) as [string, string, string, string];
  const credentials = { accessKeyId, secretAccessKey };
  const prefix = `tests/${randomUUID()}`;
  const client = clientOf(endpoint, credentials);
  const below = { Bucket: bucket, Prefix: `${prefix}/` };
  const uploads = async () => (await client.send(new ListMultipartUploadsCommand(below))).Uploads;
  // Last of all, once nothing of the test writes any more.
  t.after(() =>
    t.after(async () => {
      for (const { Key, UploadId } of (await uploads()) ?? [])
        await client.send(new AbortMultipartUploadCommand({ Bucket: bucket, Key, UploadId }));
      for (let more = true; more; ) {
        const page = await client.send(new ListObjectsV2Command(below));
        const Objects = (page.Contents ?? []).map(({ Key }) => ({ Key: Key! }));
        if (Objects.length > 0)
          await client.send(new DeleteObjectsCommand({ Bucket: bucket, Delete: { Objects } }));
        more = !!page.IsTruncated;
      }
      client.destroy();
    }),
  );
  return {
    endpoint,
    region,
    bucket,
    credentials,
    prefix,
    /** The address of the test's place, as a setting names it. */
    root: `s3://${bucket}/${prefix}`,
    put: (key: string, Body: Buffer) =>
      client.send(new PutObjectCommand({ Bucket: bucket, Key: `${prefix}/${key}`, Body })),
    /** The multipart uploads that were started and neither completed nor aborted, by key. */
    unfinished: async () =>
      ((await uploads()) ?? []).map(({ Key }) => Key!.slice(prefix.length + 1)),
  };
}

type Put = { key: string; status: number };

/** "before" drops the connection with the request unread; "after", once the bucket has done it. */
type Cut = { method: string; key: string; when: "before" | "after"; times: number };

type Stall = { method: string; key: string; partly: boolean; began: () => void; ended: () => void };

/**
 * An endpoint on this machine that passes each request on to the real bucket and its reply back.
 * It holds, delays or cuts them when the test says so, and answers nothing itself. It signs what it
 * passes on, as a request is signed for one host and one time, and a test may have moved the clock.
 * Every key it takes and tells is below the test's own place.
 */
export async function throughBucket(t: TestContext, real = realBucket(t)) {
  const { bucket, prefix } = real;
  const { hostname } = new URL(real.endpoint);
  const agent = new Agent({ keepAlive: true });
  const signers = [real.credentials, { ...real.credentials, secretAccessKey: "wrong" }].map(
    (credentials) => clientOf(real.endpoint, credentials).config.signer(),
  );
  const puts: Put[] = [];
  const requests: string[] = [];
  const cuts: Cut[] = [];
  const stalls: Stall[] = [];
  const refused = new Set<string>();
  let matches: ((key: string) => boolean) | undefined;
  let putting: ((path: string) => unknown) | undefined;
  let deleting: ((path: string) => unknown) | undefined;
  let waiting: { key: string; release: () => void } | undefined;
  let late:
    | { key: string; lost: boolean; read: () => void; seen: Promise<void>; landed: Promise<void> }
    | undefined;
  let down = false;
  let silent = false;

  /** Starts the request on its way to the bucket, signed for it and for now. */
  async function pass(req: IncomingMessage, key: string) {
    const url = new URL(req.url!, real.endpoint);
    const headers: IncomingHttpHeaders = { ...req.headers, host: hostname };
    for (const name of ["connection", "authorization", "expect", "x-amz-date"])
      delete headers[name];
    const signed = Object.entries(headers).filter(([name]) => /^(host$|x-amz-)/.test(name));
    const signer = await signers[refused.has(key) ? 1 : 0]!;
    const { headers: own } = await signer.sign(
      {
        method: req.method!,
        protocol: "https:",
        hostname,
        path: url.pathname,
        query: Object.fromEntries(url.searchParams),
        headers: {
          "x-amz-content-sha256": "UNSIGNED-PAYLOAD",
          ...(Object.fromEntries(signed) as Record<string, string>),
        },
      },
      { signingDate: new Date(performance.timeOrigin + performance.now()) },
    );
    return request({
      hostname,
      path: req.url,
      method: req.method,
      agent,
      headers: { ...headers, ...own },
    });
  }

  async function forward(req: IncomingMessage, res: ServerResponse, key: string, dropped = false) {
    const upstream = await pass(req, key);
    const response = once(upstream, "response");
    // A client that dies in the middle of a request leaves no half of it waiting here.
    // It may be gone already, when the request was held.
    const gone = () => {
      if (!req.readableEnded) upstream.destroy(new Error("The client is gone"));
    };
    if (req.destroyed) gone();
    else req.once("close", gone);
    req.pipe(upstream);
    const [reply] = (await response) as [IncomingMessage];
    if (dropped) {
      reply.resume();
      await once(reply, "end");
      return void res.destroy();
    }
    res.writeHead(reply.statusCode!, { ...reply.headers, connection: "close" });
    await pipeline(reply, res);
  }

  /** Takes half of the first piece of a body, or sends that much of a reply, and then nothing. */
  async function stall(req: IncomingMessage, res: ServerResponse, key: string, stalled: Stall) {
    res.once("close", stalled.ended);
    if (req.method === "PUT") {
      await once(req, "readable");
      req.read(1);
    } else if (stalled.partly) {
      const upstream = await pass(req, key);
      upstream.end();
      const [reply] = (await once(upstream, "response")) as [IncomingMessage];
      res.writeHead(reply.statusCode!, { ...reply.headers, connection: "close" });
      const [piece] = (await once(reply, "data")) as [Buffer];
      reply.destroy();
      res.write(piece.subarray(0, piece.length / 2));
    }
    stalled.began();
  }

  /** Waits for the other request of the pair that is to reach the bucket at once. */
  async function pair(key: string) {
    if (waiting) {
      if (waiting.key === key) waiting.release();
      return;
    }
    const { promise, resolve } = Promise.withResolvers<void>();
    waiting = { key, release: resolve };
    // With no second one, the test's own checks fail.
    const timer = setTimeout(resolve, 10_000);
    await promise;
    clearTimeout(timer);
    waiting = matches = undefined;
  }

  /** Loses the reply of this PUT, and sends it on only after the next read of its object. */
  async function lose(req: IncomingMessage, res: ServerResponse, key: string) {
    const { seen } = late!;
    const { promise, resolve } = Promise.withResolvers<void>();
    late!.lost = true;
    late!.landed = promise;
    const body = Buffer.concat(await req.toArray());
    res.destroy();
    await seen;
    try {
      const upstream = await pass(req, key);
      upstream.end(body);
      const [reply] = (await once(upstream, "response")) as [IncomingMessage];
      await reply.toArray();
    } finally {
      late = undefined;
      resolve();
    }
  }

  async function handle(req: IncomingMessage, res: ServerResponse) {
    const url = new URL(req.url!, real.endpoint);
    const key = decodeURIComponent(url.pathname).slice(`/${bucket}/${prefix}/`.length);
    requests.push(`${req.method} /${key}${url.search}`);
    if (down) return void res.destroy();
    if (silent) return;
    const of = (one: { method: string; key: string }) =>
      one.method === req.method && key.endsWith(one.key);
    const stalled = stalls.findIndex(of);
    if (stalled >= 0) return stall(req, res, key, stalls.splice(stalled, 1)[0]!);
    const dropped = cuts.find((cut) => cut.times > 0 && of(cut));
    if (dropped) dropped.times--;
    if (dropped?.when === "before") return void res.destroy();
    if (req.method !== "PUT") {
      if (req.method === "DELETE") await deleting?.(`/${key}`);
      const held = req.method === "GET" && late?.lost && key.endsWith(late.key) && late;
      await forward(req, res, key, !!dropped);
      if (held) held.read();
      return;
    }
    res.once("finish", () => puts.push({ key, status: res.statusCode }));
    await putting?.(`/${key}`);
    if (matches?.(key)) await pair(key);
    if (late && key.endsWith(late.key) && !url.searchParams.has("partNumber")) {
      if (!late.lost) return lose(req, res, key);
      // The one that was lost arrives first.
      await late.landed;
    }
    await forward(req, res, key, !!dropped);
  }

  const server = createServer((req, res) => {
    handle(req, res).catch((error) => res.destroy(error));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    waiting?.release();
    server.closeAllConnections();
    await server[Symbol.asyncDispose]();
    agent.destroy();
    t.diagnostic(`${requests.length} requests to the bucket`);
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Expected TCP address");
  const endpoint = `http://127.0.0.1:${address.port}`;
  return {
    ...real,
    endpoint,
    /** Not the bucket's: what comes here is signed again. */
    credentials: { accessKeyId: "test", secretAccessKey: "test" },
    /** The test's place, for a plain request. */
    url: `${endpoint}/${bucket}/${prefix}`,
    /** Every PUT that was answered. */
    puts,
    /** Every request so far: its method, key and query. */
    requests,
    /** Resolves once no request has come for a second: the deletes that follow a publish are done. */
    async quiet() {
      for (let seen = -1; seen !== requests.length; await sleep(1_000)) seen = requests.length;
    },
    /** How many of the drops asked for are still to happen. */
    drops: () => cuts.reduce((sum, c) => sum + c.times, 0),
    /** Drops the connection of the next `times` requests of this method for keys that end in `key`. */
    drop(method: string, key: string, when: Cut["when"], times = 1) {
      cuts.push({ method, key, when, times });
    },
    /**
     * Stops the next request of this method for a key that ends in `key` part way through its body
     * or its reply, or, when not `partly`, a GET or a DELETE before any reply.
     */
    stall(method: "GET" | "PUT" | "DELETE", key: string, partly = true) {
      const [began, ended] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
      stalls.push({ method, key, partly, began: began.resolve, ended: ended.resolve });
      return { began: began.promise, ended: ended.promise };
    },
    /** Signs every request for `key` with a wrong secret, so that the bucket refuses it. */
    refuse(key: string) {
      refused.add(key);
    },
    /** Drops every connection while it is down, with the request unread. */
    down(now: boolean) {
      down = now;
    },
    /** Takes requests while it is silent, and never answers them, not when it is back either. */
    silent(now: boolean) {
      silent = now;
    },
    /** Calls back with the path of each object as its PUT arrives, and holds the PUT until that is done. */
    onPut(seen: typeof putting) {
      putting = seen;
    },
    /** The same for each DELETE. */
    onDelete(seen: typeof deleting) {
      deleting = seen;
    },
    /** Loses the reply of the next PUT of a key that ends in `key`, and lands it after the next read. */
    late(key: string) {
      const { promise, resolve } = Promise.withResolvers<void>();
      late = { key, lost: false, read: resolve, seen: promise, landed: promise };
    },
    /** Sends the next two PUTs of a key that `predicate` picks to the bucket at once. */
    collide(predicate: (key: string) => boolean) {
      matches = predicate;
    },
  };
}
