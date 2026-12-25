import { checkDeadline, readOptions } from "./deadline.ts";
import { createHash, randomBytes } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { lookup as dnsLookup } from "node:dns";
import type { LookupAddress } from "node:dns";
import http from "node:http";
import https from "node:https";
import { isIP } from "node:net";
import { join } from "node:path";
import { GroveIndexError } from "./errors.ts";
import { isPublicAddress } from "./formats.ts";

/** A URL's body in the content-addressed cache. `fetched` is true only when bytes were transferred. */
export interface CachedBody {
  url: string;
  sha256: string;
  path: string;
  fetched: boolean;
  contentType?: string;
  size: number;
}

interface UrlRecord {
  url: string;
  sha256: string;
  etag?: string;
  lastModified?: string;
  contentType?: string;
  size: number;
}

const MAX_REDIRECTS = 5;

function refuse(url: string, reason: string): GroveIndexError {
  return new GroveIndexError("invalid_input", `Refusing ${url}: ${reason}.`, {
    hint: "Give a public https URL.",
    details: { url },
  });
}

function parse(url: string): URL {
  try {
    return new URL(url);
  } catch (cause) {
    throw new GroveIndexError("invalid_input", `Not a URL: ${url}.`, { cause, details: { url } });
  }
}

/** Refuses a URL that is not https or whose host is an IP literal that is not public. */
export function assertPublicHttps(url: string): void {
  const parsed = parse(url);
  if (parsed.protocol !== "https:") throw refuse(url, "only https is fetched");
  const host = parsed.hostname.replace(/^\[|\]$/g, "");
  if (isIP(host) !== 0 && !isPublicAddress(host)) throw refuse(url, "the address is not public");
}

type LookupCallback = (
  err: Error | null,
  address: string | LookupAddress[],
  family?: number,
) => void;

function publicLookup(url: string) {
  return (host: string, options: { all?: boolean }, callback: LookupCallback): void => {
    dnsLookup(host, { all: true }, (err, addresses) => {
      if (err) return callback(err, "");
      if (addresses.length === 0 || addresses.some((a) => !isPublicAddress(a.address))) {
        return callback(refuse(url, `${host} resolves to a non-public address`), "");
      }
      if (options.all) return callback(null, addresses);
      const first = addresses[0] as LookupAddress;
      callback(null, first.address, first.family);
    });
  };
}

function failed(url: string, message: string, status?: number, cause?: unknown): GroveIndexError {
  return new GroveIndexError("download_failed", message, {
    details: status === undefined ? { url } : { url, status },
    ...(cause === undefined ? {} : { cause }),
  });
}

function header(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

/** A content-addressed cache of fetched URLs under `dir`, revalidated with ETag and Last-Modified. */
export function urlCache(
  dir: string,
  options: { publicOnly?: boolean; timeoutMs?: number } = {},
): {
  get(url: string, o?: { maxBytes?: number }): Promise<CachedBody>;
  read(body: CachedBody): Promise<Uint8Array>;
} {
  const publicOnly = options.publicOnly === true;
  const timeoutMs = options.timeoutMs ?? 60000;
  const bodyPath = (sha256: string) => join(dir, "sha256", sha256);
  const recordPath = (url: string) =>
    join(dir, "urls", `${createHash("sha256").update(url).digest("hex")}.json`);

  async function readRecord(url: string): Promise<UrlRecord | undefined> {
    try {
      const record = JSON.parse(await readFile(recordPath(url), "utf8")) as UrlRecord;
      await stat(bodyPath(record.sha256));
      return record;
    } catch {
      return undefined;
    }
  }

  function cached(record: UrlRecord, fetched: boolean): CachedBody {
    return {
      url: record.url,
      sha256: record.sha256,
      path: bodyPath(record.sha256),
      fetched,
      ...(record.contentType === undefined ? {} : { contentType: record.contentType }),
      size: record.size,
    };
  }

  async function writeAtomic(target: string, data: string): Promise<void> {
    checkDeadline();
    const temp = join(dir, `${process.pid}.${randomBytes(6).toString("hex")}.part`);
    try {
      await writeFile(temp, data);
      await rename(temp, target);
    } catch (cause) {
      await rm(temp, { force: true });
      throw cause;
    }
  }

  function request(url: string, headers: Record<string, string>): Promise<http.IncomingMessage> {
    return new Promise((resolve, reject) => {
      const parsed = new URL(url);
      const client = parsed.protocol === "https:" ? https : http;
      const hostname = parsed.hostname.replace(/^\[|\]$/g, "");
      const req = client.request(
        url,
        {
          method: "GET",
          signal: readOptions().signal,
          headers: { "user-agent": "GroveIndex", "accept-encoding": "identity", ...headers },
          timeout: timeoutMs,
          ...(publicOnly && isIP(hostname) === 0 ? { lookup: publicLookup(url) as never } : {}),
        },
        resolve,
      );
      req.on("timeout", () => req.destroy(failed(url, `Timed out fetching ${url}.`)));
      req.on("error", (error) => {
        if (error instanceof GroveIndexError) return reject(error);
        const refused = (error as { cause?: unknown }).cause;
        reject(
          refused instanceof GroveIndexError
            ? refused
            : failed(url, `Could not fetch ${url}: ${error.message}`, undefined, error),
        );
      });
      req.end();
    });
  }

  async function get(url: string, o: { maxBytes?: number } = {}): Promise<CachedBody> {
    const first = parse(url);
    if (first.protocol !== "http:" && first.protocol !== "https:") {
      throw new GroveIndexError("invalid_input", `Only http and https URLs are fetched: ${url}.`, {
        details: { url },
      });
    }
    checkDeadline();
    const record = await readRecord(url);

    const headers: Record<string, string> = {};
    if (record?.etag) headers["if-none-match"] = record.etag;
    if (record?.lastModified) headers["if-modified-since"] = record.lastModified;

    let current = url;
    let res: http.IncomingMessage | undefined;
    for (let hop = 0; ; hop++) {
      if (publicOnly) assertPublicHttps(current);
      res = await request(current, headers);
      const status = res.statusCode ?? 0;
      const location = header(res.headers.location);
      if (status >= 300 && status < 400 && status !== 304 && location) {
        res.resume();
        if (hop >= MAX_REDIRECTS) throw failed(url, `Too many redirects fetching ${url}.`);
        current = new URL(location, current).toString();
        const next = parse(current);
        if (next.protocol !== "http:" && next.protocol !== "https:") {
          throw new GroveIndexError("invalid_input", `Refusing redirect to ${current}.`, {
            details: { url: current },
          });
        }
        continue;
      }
      break;
    }

    const status = res.statusCode ?? 0;
    if (status === 304 && record) {
      res.resume();
      return cached(record, false);
    }
    if (status < 200 || status >= 300) {
      res.resume();
      throw failed(url, `Fetching ${url} returned HTTP ${status}.`, status);
    }

    checkDeadline();
    await mkdir(join(dir, "sha256"), { recursive: true });
    checkDeadline();
    await mkdir(join(dir, "urls"), { recursive: true });
    checkDeadline();
    const temp = join(dir, `${process.pid}.${randomBytes(6).toString("hex")}.part`);
    const hash = createHash("sha256");
    const out = createWriteStream(temp);
    let size = 0;
    const response = res;
    try {
      await new Promise<void>((resolve, reject) => {
        out.on("error", reject);
        out.on("finish", resolve);
        response.on("error", (error) =>
          reject(failed(url, `Could not fetch ${url}: ${error.message}`, undefined, error)),
        );
        response.on("aborted", () => reject(failed(url, `Connection closed fetching ${url}.`)));
        response.on("timeout", () => reject(failed(url, `Timed out fetching ${url}.`)));
        response.on("data", (chunk: Buffer) => {
          size += chunk.length;
          if (o.maxBytes !== undefined && size > o.maxBytes) {
            reject(failed(url, `${url} is larger than ${o.maxBytes} bytes.`, status));
            response.destroy();
            return;
          }
          hash.update(chunk);
          if (!out.write(chunk)) {
            response.pause();
            out.once("drain", () => response.resume());
          }
        });
        response.on("end", () => out.end());
      });
    } catch (error) {
      // It may be opening the file still, which would then be made after the delete.
      if (!out.closed) await new Promise<void>((done) => out.once("close", done).destroy());
      await rm(temp, { force: true });
      throw error;
    }

    const sha256 = hash.digest("hex");
    try {
      checkDeadline();
      const target = bodyPath(sha256);
      const exists = await stat(target).then(
        () => true,
        () => false,
      );
      checkDeadline();
      if (exists) await rm(temp, { force: true });
      else await rename(temp, target);
    } catch (cause) {
      await rm(temp, { force: true });
      throw cause;
    }

    const etag = header(res.headers.etag);
    const lastModified = header(res.headers["last-modified"]);
    const contentType = header(res.headers["content-type"]);
    const next: UrlRecord = {
      url,
      sha256,
      ...(etag === undefined ? {} : { etag }),
      ...(lastModified === undefined ? {} : { lastModified }),
      ...(contentType === undefined ? {} : { contentType }),
      size,
    };
    checkDeadline();
    await writeAtomic(recordPath(url), JSON.stringify(next));
    return cached(next, true);
  }

  return {
    get,
    async read(body) {
      return new Uint8Array(await readFile(body.path, { signal: readOptions().signal }));
    },
  };
}
