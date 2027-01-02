import { createHash, type Hash } from "node:crypto";
import { mkdir, open, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { basename, dirname, join, relative } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { ASK_MS, hold } from "./ledger-lock.ts";

export async function withDownloadLock<T>(root: string, target: string, work: () => Promise<T>) {
  const dir = join(root, ".downloads");
  await mkdir(dir, { recursive: true });
  const key = createHash("sha256").update(relative(root, target)).digest("hex");
  const path = join(dir, key + ".lock");
  let held = hold(path);
  while (!held) {
    await sleep(ASK_MS);
    held = hold(path);
  }
  try {
    return await work();
  } finally {
    held.release();
  }
}

export async function discard(path: string) {
  await rm(path, { force: true });
  await rm(path + ".validator", { force: true });
}

// Older installers don't take our lock. Only reclaim a PID's file if it has exited.
export async function cleanup(target: string) {
  await discard(target + ".part");
  const prefix = basename(target) + ".";
  for (const name of await readdir(dirname(target)).catch((error) => {
    if (error.code === "ENOENT") return [];
    throw error;
  })) {
    if (!name.startsWith(prefix)) continue;
    const match = /^(\d+)\.\d+\.part$/.exec(name.slice(prefix.length));
    if (!match) continue;
    const pid = Number(match[1]);
    if (pid < 1 || pid > 2147483647) continue;
    try {
      process.kill(pid, 0);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ESRCH")
        await rm(join(dirname(target), name), { force: true });
    }
  }
}

export async function size(path: string) {
  try {
    return (await stat(path)).size;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return 0;
    throw error;
  }
}

interface Interval {
  start: number;
  end: number;
  total: number;
  whole: string;
}

function validator(headers: Headers) {
  const tag = headers.get("etag");
  return tag?.startsWith('"') ? tag : headers.get("last-modified");
}

// The caller owns the destination lock. Persist only bytes actually written, so an
// abrupt exit needs no checkpoint update. ZIP intervals have an exclusive end.
export async function receive(
  url: string,
  path: string,
  options: { request?: typeof fetch; interval?: Interval; hash?: Hash },
): Promise<{ path: string; resumed: boolean }> {
  const { request = fetch, interval, hash } = options;
  let offset = await size(path);
  const start = interval?.start ?? 0;
  if (interval && offset === interval.end - start) return { path, resumed: true };
  if (interval && offset > interval.end - start) offset = 0;
  const saved = offset ? await readFile(path + ".validator", "utf8").catch(() => null) : null;
  const headers = new Headers({ "Accept-Encoding": "identity" });
  if (interval || offset)
    headers.set("Range", `bytes=${start + offset}-${interval ? interval.end - 1 : ""}`);
  if (offset && saved) headers.set("If-Range", saved);
  const res = await request(url, { headers });
  const current = validator(res.headers);
  let expected: number | undefined;
  if (res.status === 206) {
    const range = /^bytes (\d+)-(\d+)\/(\d+)$/i.exec(res.headers.get("content-range") ?? "");
    const total = Number(range?.[3]);
    const end = interval?.end ?? total;
    if (
      headers.has("Range") &&
      Number.isSafeInteger(total) &&
      total >= end &&
      end > start + offset &&
      (!interval || total === interval.total) &&
      Number(range?.[1]) === start + offset &&
      Number(range?.[2]) === end - 1 &&
      !(saved && current && current !== saved) &&
      (res.headers.get("content-encoding") ?? "identity") === "identity"
    ) {
      expected = end - start;
    }
  }
  if (res.status === 200) {
    offset = 0;
    if (interval) {
      path = interval.whole;
      expected = interval.total;
    }
  } else if (expected === undefined) {
    await res.body?.cancel();
    if (offset && [206, 400, 412, 416, 501].includes(res.status)) {
      await discard(path);
      return receive(url, path, options);
    }
    throw Error(`Invalid download from ${url} (HTTP ${res.status})`);
  }
  if (!res.body) throw Error("Missing download body");
  // Read before opening the file. A disconnect can discard queued body chunks.
  let file;
  try {
    let bytes = offset;
    for await (const chunk of res.body) {
      if (!file) {
        file = await open(path, offset ? "a" : "w");
        if (!offset) await writeFile(path + ".validator", current ?? "");
      }
      bytes += chunk.length;
      if (expected !== undefined && bytes > expected) throw Error("Oversized download range");
      if (!offset) hash?.update(chunk);
      await file.writeFile(chunk);
    }
    if (!file && !offset) await writeFile(path, "");
    if (expected !== undefined && bytes !== expected)
      throw Error(interval ? "Incomplete CUDA package range" : "Incomplete download range");
  } finally {
    await file?.close();
  }
  return { path, resumed: offset > 0 };
}
