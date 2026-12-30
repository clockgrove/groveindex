import assert from "node:assert/strict";
import { readdir, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { type TestContext } from "node:test";
import type { Current } from "../../src/bucket-copy.ts";
import { GroveIndexClient } from "../../src/client.ts";
import { GroveIndexError } from "../../src/errors.ts";
import { bearer } from "./access.ts";
import { throughBucket } from "./bucket.ts";
import { cleanupLast, tempDir } from "./fixture.ts";
import { serveProcess } from "./serve.ts";
import { until } from "./until.ts";

export const note = (id: string) => ({ id, markdown: `${id} is a note about a lantern` });

/** A bucket, and what starts a server whose saves wait for its copy there, each on a folder of its own. */
export async function place(t: TestContext, clock = false) {
  const s3 = await throughBucket(t);
  const env = {
    AWS_ACCESS_KEY_ID: s3.credentials.accessKeyId,
    AWS_SECRET_ACCESS_KEY: s3.credentials.secretAccessKey,
    // Not one that is set where the tests run.
    AWS_SESSION_TOKEN: undefined,
  };
  const serve = async (flags: string[] = [], on?: string, place = "copy") => {
    const copy = ["--copy", `${s3.root}/${place}`, "--copy-endpoint", s3.endpoint];
    const dir = on ?? (await tempDir("saved-in-copy"));
    cleanupLast(t, dir);
    const server = await serveProcess(
      t,
      ["--index", dir, ...copy, "--saved-in-copy", ...flags],
      env,
      ".",
      clock,
    );
    // One try: a save that is sent again would be answered by the next server.
    const client = new GroveIndexClient({ url: server.url, key: bearer, retries: 0 });
    /** The container is lost: the process is killed, and its disk is gone. */
    const lose = async () => {
      server.child.kill("SIGKILL");
      await server.closed;
      await rm(dir, { recursive: true });
    };
    const stop = async () => {
      server.child.kill("SIGTERM");
      await server.closed;
    };
    return { ...server, dir, client, lose, stop };
  };
  const current = async (): Promise<Current | undefined> => {
    const reply = await fetch(`${s3.url}/copy/current`);
    return reply.ok ? ((await reply.json()) as Current) : undefined;
  };
  const swaps = () =>
    s3.puts.filter(({ key, status }) => key === "copy/current" && status === 200).length;
  /** Holds the first PUT that `which` names until `release`, and resolves `arrived` when it comes. */
  const hold = (which: (path: string, nth: number) => boolean) => {
    const held = Promise.withResolvers<void>();
    const arrived = Promise.withResolvers<void>();
    let nth = 0;
    let found = false;
    s3.onPut(async (path) => {
      if (found || !which(path, ++nth)) return;
      found = true;
      arrived.resolve();
      await held.promise;
    });
    const release = () => {
      s3.onPut(undefined);
      held.resolve();
    };
    return { arrived: arrived.promise, release };
  };
  return { s3, serve, current, swaps, hold };
}

export const ids = async (client: GroveIndexClient) =>
  (await client.list({ limit: 1000 })).documents.map(({ id }) => id).sort();

export const refused = async (work: Promise<unknown>) => {
  const error = await work.then(
    () => undefined,
    (error) => error,
  );
  assert.ok(error instanceof GroveIndexError, "the write was refused");
  return error;
};

/** The files of the documents table's rows, the largest first. */
export async function dataFiles(dir: string) {
  const table = (await readdir(dir)).find((name) => name.startsWith("documents_"))!;
  const files = (await readdir(join(dir, table, "data"))).map((name) => ({
    key: `${table}/data/${name}`,
    path: join(dir, table, "data", name),
  }));
  const sized = await Promise.all(
    files.map(async (f) => ({ ...f, size: (await stat(f.path)).size })),
  );
  return sized.sort((a, b) => b.size - a.size);
}
