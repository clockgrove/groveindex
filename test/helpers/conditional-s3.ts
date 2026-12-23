import { once } from "node:events";
import { Agent, createServer, type IncomingMessage, request, type ServerResponse } from "node:http";
import { pipeline } from "node:stream/promises";
import type { TestContext } from "node:test";
import { HeadObjectCommand, S3Client, S3ServiceException } from "@aws-sdk/client-s3";
import { startS3 } from "./s3.ts";

type Put = {
  key: string;
  ifNoneMatch?: string;
  ifMatch?: string;
  status: number;
};

/** "before" drops the connection with the request unread; "after", once the bucket has done it. */
type Cut = { method: string; key: string; when: "before" | "after"; times: number };

export async function startConditionalS3(t: TestContext) {
  const { endpoint, region, bucket, credentials } = await startS3(t);
  const client = new S3Client({
    endpoint,
    region,
    credentials,
    forcePathStyle: true,
    maxAttempts: 1,
    requestHandler: { httpAgent: new Agent({ keepAlive: false }) },
  });
  const puts: Put[] = [];
  const requests: string[] = [];
  const pending = new Map<string, Promise<void>>();
  let matches: ((key: string) => boolean) | undefined;
  let putting: ((key: string) => void) | undefined;
  const cuts: Cut[] = [];
  const refusals: { key: string; times: number; landed: boolean }[] = [];
  let waiting: { key: string; release: (paired: boolean) => void } | undefined;

  async function pair(key: string) {
    if (waiting) {
      if (waiting.key !== key) return true;
      waiting.release(true);
      matches = undefined;
      return true;
    }
    const { promise, resolve } = Promise.withResolvers<boolean>();
    waiting = { key, release: resolve };
    const timer = setTimeout(() => resolve(false), 10_000);
    const paired = await promise;
    clearTimeout(timer);
    waiting = undefined;
    matches = undefined;
    return paired;
  }

  async function etag(key: string) {
    try {
      return (await client.send(new HeadObjectCommand({ Bucket: bucket, Key: key }))).ETag;
    } catch (error) {
      if (error instanceof S3ServiceException && error.$metadata.httpStatusCode === 404) return;
      throw error;
    }
  }

  async function forward(req: IncomingMessage, res: ServerResponse, dropped = false) {
    // Lease expiry waits can race idle socket retirement on either side of the proxy.
    const upstream = request(endpoint + req.url, {
      method: req.method,
      agent: false,
      headers: { ...req.headers, connection: "close" },
    });
    const response = once(upstream, "response");
    req.pipe(upstream);
    const [reply] = await response;
    if (dropped) {
      reply.resume();
      await once(reply, "end");
      return void res.destroy();
    }
    res.writeHead(reply.statusCode, reply.headers);
    await pipeline(reply, res);
  }

  /** Passes a PUT on without its answer. */
  async function store(req: IncomingMessage) {
    const upstream = request(endpoint + req.url, {
      method: "PUT",
      agent: false,
      headers: { ...req.headers, connection: "close" },
    });
    const response = once(upstream, "response");
    req.pipe(upstream);
    const [reply] = await response;
    reply.resume();
    await once(reply, "end");
  }

  async function handle(req: IncomingMessage, res: ServerResponse) {
    const key = decodeURIComponent(req.url!.split("?")[0]!.slice(bucket.length + 2));
    requests.push(`${req.method} ${req.url}`);
    const dropped = cuts.find((c) => c.times > 0 && c.method === req.method && key.endsWith(c.key));
    if (dropped) dropped.times--;
    if (dropped?.when === "before") return void res.destroy();
    if (req.method !== "PUT") return forward(req, res, !!dropped);
    putting?.(`/${key}`);
    const refusal = refusals.find((r) => r.times > 0 && key.endsWith(r.key));
    if (refusal) {
      refusal.times--;
      if (refusal.landed) await store(req);
      else req.resume();
      res.writeHead(429, { "content-type": "application/xml" });
      return void res.end("<Error><Code>TooManyRequests</Code><Message>Slow</Message></Error>");
    }
    const ifNoneMatch = req.headers["if-none-match"];
    const ifMatch = req.headers["if-match"];
    res.once("finish", () => puts.push({ key, ifNoneMatch, ifMatch, status: res.statusCode }));
    if (matches?.(key) && !(await pair(key))) {
      req.resume();
      res.writeHead(504).end("Timed out waiting for competing PUT");
      return;
    }

    // S3rver does not enforce PUT preconditions. Keep HEAD and PUT atomic per key.
    const previous = pending.get(key);
    const { promise, resolve } = Promise.withResolvers<void>();
    pending.set(key, promise);
    try {
      await previous;
      if (ifNoneMatch || ifMatch) {
        const current = await etag(key);
        if ((ifNoneMatch === "*" && current) || (ifMatch && current !== ifMatch)) {
          req.resume();
          res
            .writeHead(412, { "content-type": "application/xml" })
            .end(
              "<Error><Code>PreconditionFailed</Code><Message>Precondition failed</Message></Error>",
            );
          return;
        }
      }
      await forward(req, res, !!dropped);
    } finally {
      resolve();
      if (pending.get(key) === promise) pending.delete(key);
    }
  }

  const server = createServer((req, res) => {
    res.setHeader("connection", "close");
    handle(req, res).catch((error) => res.destroy(error));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    waiting?.release(false);
    client.destroy();
    server.closeAllConnections();
    await server[Symbol.asyncDispose]();
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Expected TCP address");
  return {
    endpoint: `http://127.0.0.1:${address.port}`,
    region,
    bucket,
    credentials,
    puts,
    /** Every request so far. */
    requests,
    /** How many of the drops asked for are still to happen. */
    drops: () => cuts.reduce((sum, c) => sum + c.times, 0),
    /** Drops the connection of the next `times` requests of this method for keys that end in `key`. */
    drop(method: string, key: string, when: Cut["when"], times = 1) {
      cuts.push({ method, key, when, times });
    },
    /** Refuses the next `times` PUTs of keys that end in `key`, as R2 does when they come too fast.
     * `landed` stores them all the same. */
    refuse(key: string, times: number, landed = false) {
      refusals.push({ key, times, landed });
    },
    /** Calls back with the path of each object as its PUT arrives. */
    onPut(seen: typeof putting) {
      putting = seen;
    },
    collide(predicate: (key: string) => boolean) {
      matches = predicate;
    },
  };
}
