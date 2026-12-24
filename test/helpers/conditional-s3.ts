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
  let putting: ((key: string) => unknown) | undefined;
  const cuts: Cut[] = [];
  let waiting: { key: string; release: (paired: boolean) => void } | undefined;
  // S3rver starts multipart uploads but can neither list nor abort them, so they are kept here.
  const uploads = new Map<string, string>();
  let late: { key: string; read: PromiseWithResolvers<void> } | undefined;
  let down = false;
  let silent = false;

  /** Sends a request with a body already read, and answers the status and the reply's text. */
  async function send(req: IncomingMessage, body: Buffer) {
    const upstream = request(endpoint + req.url, {
      method: req.method,
      agent: false,
      headers: { ...req.headers, connection: "close" },
    });
    upstream.end(body);
    const [reply] = (await once(upstream, "response")) as [IncomingMessage];
    return { reply, text: Buffer.concat(await reply.toArray()).toString() };
  }

  const refuse = (res: ServerResponse) =>
    res
      .writeHead(412, { "content-type": "application/xml" })
      .end("<Error><Code>PreconditionFailed</Code><Message>Precondition failed</Message></Error>");

  /** The multipart calls: answers true when the request was one. */
  async function multipart(req: IncomingMessage, res: ServerResponse, key: string) {
    const query = new URL(req.url!, endpoint).searchParams;
    const id = query.get("uploadId");
    if (req.method === "GET" && query.has("uploads")) {
      const prefix = query.get("prefix") ?? "";
      const listed = [...uploads]
        .filter(([, name]) => name.startsWith(prefix))
        .map(([id, name]) => `<Upload><Key>${name}</Key><UploadId>${id}</UploadId></Upload>`);
      res
        .writeHead(200, { "content-type": "application/xml" })
        .end(
          `<ListMultipartUploadsResult><IsTruncated>false</IsTruncated>${listed.join("")}</ListMultipartUploadsResult>`,
        );
    } else if (req.method === "DELETE" && id) {
      uploads.delete(id);
      res.writeHead(204).end();
    } else if (req.method === "POST" && (id || query.has("uploads"))) {
      const body = Buffer.concat(await req.toArray());
      if (id) uploads.delete(id);
      // As R2 does: a completion whose condition fails ends the upload.
      if (id && req.headers["if-none-match"] === "*" && (await etag(key)))
        return (refuse(res), true);
      const { reply, text } = await send(req, body);
      const started = /<UploadId>([^<]+)</.exec(id ? "" : text)?.[1];
      if (started) uploads.set(started, key);
      res.writeHead(reply.statusCode!, { "content-type": "application/xml" }).end(text);
    } else return false;
    return true;
  }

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
    // A client that dies in the middle of a request leaves no half of it waiting here.
    // It may be gone already, when the request waited for another of its key.
    const gone = () => {
      if (!req.readableEnded) upstream.destroy(new Error("The client is gone"));
    };
    if (req.destroyed) gone();
    else req.once("close", gone);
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

  /** Runs what touches one object after what came before it for the same key. */
  async function inTurn<T>(key: string, run: () => Promise<T>): Promise<T> {
    const previous = pending.get(key);
    const { promise, resolve } = Promise.withResolvers<void>();
    pending.set(key, promise);
    try {
      await previous;
      return await run();
    } finally {
      resolve();
      if (pending.get(key) === promise) pending.delete(key);
    }
  }

  /** Reads an object. S3rver would send half of one that is written meanwhile, which no bucket does. */
  async function whole(req: IncomingMessage, res: ServerResponse, key: string) {
    const { reply, body } = await inTurn(key, async () => {
      const upstream = request(endpoint + req.url, {
        agent: false,
        headers: { ...req.headers, connection: "close" },
      });
      upstream.end();
      const [reply] = (await once(upstream, "response")) as [IncomingMessage];
      return { reply, body: Buffer.concat(await reply.toArray()) };
    });
    res.writeHead(reply.statusCode!, reply.headers).end(body);
  }

  async function handle(req: IncomingMessage, res: ServerResponse) {
    const key = decodeURIComponent(req.url!.split("?")[0]!.slice(bucket.length + 2));
    requests.push(`${req.method} ${req.url}`);
    if (down) return void res.destroy();
    if (silent) return;
    const dropped = cuts.find((c) => c.times > 0 && c.method === req.method && key.endsWith(c.key));
    if (dropped) dropped.times--;
    if (dropped?.when === "before") return void res.destroy();
    if (await multipart(req, res, key)) return;
    if (req.method === "GET" && late && key.endsWith(late.key)) {
      await forward(req, res);
      return late.read.resolve();
    }
    if (req.method === "GET" && key && !dropped) return whole(req, res, key);
    if (req.method !== "PUT") return forward(req, res, !!dropped);
    await putting?.(`/${key}`);
    const ifNoneMatch = req.headers["if-none-match"];
    const ifMatch = req.headers["if-match"];
    res.once("finish", () => puts.push({ key, ifNoneMatch, ifMatch, status: res.statusCode }));
    if (matches?.(key) && !(await pair(key))) {
      req.resume();
      res.writeHead(504).end("Timed out waiting for competing PUT");
      return;
    }

    // S3rver does not enforce PUT preconditions. Keep HEAD and PUT atomic per key.
    // A reply that is lost, and a write that lands only after the next read of the object.
    let body: Buffer | undefined;
    if (
      late &&
      key.endsWith(late.key) &&
      !new URL(req.url!, endpoint).searchParams.has("partNumber")
    ) {
      const { read } = late;
      body = Buffer.concat(await req.toArray());
      res.destroy();
      await read.promise;
      late = undefined;
    }
    await inTurn(key, async () => {
      if (ifNoneMatch || ifMatch) {
        const current = await etag(key);
        if ((ifNoneMatch === "*" && current) || (ifMatch && current !== ifMatch)) {
          req.resume();
          if (!body) refuse(res);
          return;
        }
      }
      if (body) await send(req, body);
      else await forward(req, res, !!dropped);
    });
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
    /** Drops every connection while it is down, with the request unread. */
    down(now: boolean) {
      down = now;
    },
    /** Takes requests while it is silent, and never answers them, not when it is back either. */
    silent(now: boolean) {
      silent = now;
    },
    /** Calls back with the path of each object as its PUT arrives. */
    onPut(seen: typeof putting) {
      putting = seen;
    },
    /** Loses the reply of the next PUT of a key that ends in `key`, and lands it after the next read. */
    late(key: string) {
      late = { key, read: Promise.withResolvers() };
    },
    /** The multipart uploads that were started and neither completed nor aborted, by key. */
    unfinished: () => [...uploads.values()],
    collide(predicate: (key: string) => boolean) {
      matches = predicate;
    },
  };
}
