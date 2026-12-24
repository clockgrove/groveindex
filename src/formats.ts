/**
 * Maps two agent-side result formats to documents for `put`: `"firecrawl"` (a scrape result, a
 * crawl's `data[]`, or an MCP tool result carrying either) and `"workiq"` (an MCP `retrieve` or
 * `fetch_blob` result, read from `structuredContent`).
 */
import type { LookupAddress } from "node:dns";
import { promises as dns } from "node:dns";
import { get } from "node:https";
import { isIP } from "node:net";
import type { PutDocument } from "./contract/documents.ts";
import { GroveIndexError } from "./errors.ts";
import { DEFAULT_BODY_LIMIT } from "./push.ts";
import type { Fields } from "./store.ts";

export type PutFormat = "firecrawl" | "workiq";
export const PUT_FORMATS: readonly PutFormat[] = ["firecrawl", "workiq"];

export const FORMAT_FIELDS: Fields = {
  title: "string",
  description: "string",
  language: "string",
  statusCode: "number",
  etag: "string",
  contentType: "string",
  sensitivityLabel: "string",
};

export interface FromFormatOptions {
  /** Fetches a screenshot URL and returns it base64; defaults to `fetchPublicImage`. */
  fetchScreenshot?: (url: string) => Promise<string>;
  limit?: number;
}

type Obj = Record<string, unknown>;
type FieldMap = Record<string, string | number>;

const invalid = (message: string, hint?: string): GroveIndexError =>
  new GroveIndexError("invalid_input", message, hint === undefined ? {} : { hint });

const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);

const str = (v: unknown): string | undefined => {
  const s = Array.isArray(v) ? v.find((x) => typeof x === "string") : v;
  return typeof s === "string" && s !== "" ? s : undefined;
};

const firstString = (...values: unknown[]): string | undefined => {
  for (const v of values) {
    const s = str(v);
    if (s !== undefined) return s;
  }
  return undefined;
};

export async function fromFormat(
  format: PutFormat,
  result: unknown,
  options: FromFormatOptions = {},
): Promise<PutDocument[]> {
  if (format === "firecrawl") return firecrawl(result, options);
  if (format === "workiq") return workiq(result);
  throw invalid(
    `Unknown format ${JSON.stringify(String(format))}.`,
    `Use one of ${PUT_FORMATS.join(", ")}.`,
  );
}

/** The JSON of an MCP tool result: `structuredContent`, else the first text content that parses. */
function unwrapMcp(v: unknown): unknown {
  if (!isObj(v)) return v;
  if (v.structuredContent !== undefined) return v.structuredContent;
  if (Array.isArray(v.content)) {
    for (const c of v.content) {
      if (isObj(c) && c.type === "text" && typeof c.text === "string") {
        try {
          return JSON.parse(c.text);
        } catch {
          // not JSON; try the next part
        }
      }
    }
  }
  return v;
}

const isPage = (v: unknown): boolean => isObj(v) && ("markdown" in v || "metadata" in v);

function firecrawlPages(input: unknown): unknown[] {
  const v = unwrapMcp(input);
  if (Array.isArray(v)) return v;
  if (isObj(v) && !isPage(v) && v.data !== undefined) {
    return Array.isArray(v.data) ? v.data : [v.data];
  }
  if (isPage(v)) return [v];
  throw invalid(
    "Unrecognized firecrawl result.",
    "Give a scrape result, a crawl result with data[], a page, or an array of pages.",
  );
}

async function firecrawl(input: unknown, options: FromFormatOptions): Promise<PutDocument[]> {
  const pages = firecrawlPages(input);
  const fetchScreenshot =
    options.fetchScreenshot ??
    ((url: string) =>
      fetchPublicImage(url, options.limit === undefined ? {} : { limit: options.limit }));
  const docs: PutDocument[] = [];
  const used = new Set<string>();
  for (const [i, page] of pages.entries()) {
    if (!isObj(page) || !isPage(page)) throw invalid(`firecrawl page ${i} is not a page object.`);
    const meta: Obj = isObj(page.metadata) ? page.metadata : {};
    // canonicalUrl, else url, else sourceURL; a page whose address an earlier page of the same
    // result already took (two pages with one canonicalUrl) takes its next one, so every page
    // stays its own document.
    const candidates = [meta.canonicalUrl, meta.url, meta.sourceURL]
      .map((v) => str(v))
      .filter((v): v is string => v !== undefined);
    const first = candidates[0];
    if (first === undefined) {
      throw invalid(`firecrawl page ${i} has no metadata.canonicalUrl, url or sourceURL.`);
    }
    const uri = candidates.find((c) => !used.has(c)) ?? first;
    let id = uri;
    for (let n = 2; used.has(id); n++) id = `${uri}#page-${n}`;
    used.add(id);
    const fields: FieldMap = {};
    for (const key of ["title", "description", "language", "etag", "contentType"]) {
      const s = str(meta[key]);
      if (s !== undefined) fields[key] = s;
    }
    if (typeof meta.statusCode === "number") fields.statusCode = meta.statusCode;
    // The page's whole metadata, plus every other page key except markdown, metadata and screenshot,
    // at top level; one that collides with a metadata key goes under `page`.
    const metadata: Obj = { ...meta };
    const nested: Obj = {};
    for (const [k, v] of Object.entries(page)) {
      if (k === "markdown" || k === "metadata" || k === "screenshot") continue;
      if (k in meta) nested[k] = v;
      else metadata[k] = v;
    }
    if (Object.keys(nested).length > 0) metadata.page = nested;
    const doc: PutDocument = {
      id,
      uri,
      markdown: typeof page.markdown === "string" ? page.markdown : "",
      fields,
      metadata,
      via: "firecrawl",
      sourceUri: uri,
    };
    if (typeof page.screenshot === "string" && page.screenshot !== "") {
      doc.screenshot = await screenshotBase64(page.screenshot, fetchScreenshot);
    }
    docs.push(doc);
  }
  return docs;
}

async function screenshotBase64(
  value: string,
  fetchScreenshot: (url: string) => Promise<string>,
): Promise<string> {
  const data = /^data:image\/[^;,]+;base64,/i.exec(value);
  if (data !== null) return value.slice(data[0].length);
  if (URL.canParse(value)) {
    const u = new URL(value);
    if (u.protocol === "https:" || u.protocol === "http:") return fetchScreenshot(value);
  }
  return value;
}

/** The keys a list of retrieve hits sits under, the published `retrievalHits` first. */
const LIST_KEYS = ["retrievalHits", "results", "value", "items", "documents"];

function workiq(input: unknown): PutDocument[] {
  const top = Array.isArray(input) ? input : [input];
  const items: { item: Obj; retrieval?: Obj; toolMeta?: Obj }[] = [];
  for (const entry of top) {
    const v = unwrapMcp(entry);
    // The tool result's own `_meta` (its `sensitivityLabel` among others) sits beside
    // `structuredContent`, so it is read here, before unwrapping drops it.
    const toolMeta = isObj(entry) && isObj(entry._meta) ? entry._meta : undefined;
    const extra = toolMeta === undefined ? {} : { toolMeta };
    const list = Array.isArray(v) ? v : [v];
    for (const one of list) {
      if (!isObj(one)) throw invalid("Unrecognized workiq result.");
      const key = LIST_KEYS.find((k) => Array.isArray(one[k]));
      if (key !== undefined && !("base64Content" in one)) {
        // The wrapper's other keys (its markdown, resultCount, stoppedReason…) are kept on each hit.
        const { [key]: nested, ...wrapper } = one;
        const retrieval = Object.keys(wrapper).length > 0 ? wrapper : undefined;
        for (const item of nested as unknown[]) {
          if (!isObj(item)) throw invalid("A workiq result item is not an object.");
          items.push(retrieval === undefined ? { item, ...extra } : { item, retrieval, ...extra });
        }
      } else items.push({ item: one, ...extra });
    }
  }
  if (items.length === 0) throw invalid("The workiq result holds no documents.");
  return items.map(({ item, retrieval, toolMeta }, i) => {
    const doc = typeof item.base64Content === "string" ? blob(item, i) : retrieved(item, i);
    if (retrieval !== undefined) {
      doc.metadata = { ...doc.metadata, [key(doc.metadata, "retrieval")]: retrieval };
    }
    if (toolMeta !== undefined) {
      doc.metadata = { ...doc.metadata, [key(doc.metadata, "_meta")]: toolMeta };
    }
    // A hit's own label wins; else the result's `_meta.sensitivityLabel`, else the wrapper's.
    if (doc.fields?.sensitivityLabel === undefined) {
      const wrapperMeta = isObj(retrieval?._meta) ? retrieval._meta : undefined;
      const sensitivity = label(toolMeta?.sensitivityLabel) ?? label(wrapperMeta?.sensitivityLabel);
      if (sensitivity !== undefined) doc.fields = { ...doc.fields, sensitivityLabel: sensitivity };
    }
    return doc;
  });
}

/** `name`, or `name` prefixed with `_` until it is not a key of `o`. */
function key(o: Obj | undefined, name: string): string {
  let k = name;
  while (o !== undefined && k in o) k = `_${k}`;
  return k;
}

const sourceOf = (item: Obj): string | undefined =>
  firstString(item.sourceUrl, item.sourceURL, item.webUrl, item.url);

function label(v: unknown): string | undefined {
  if (typeof v === "string" && v !== "") return v;
  if (isObj(v)) return firstString(v.name, v.displayName, v.id);
  return undefined;
}

function blob(item: Obj, i: number): PutDocument {
  const { base64Content, ...rest } = item;
  const id = firstString(item.entityId, item.id, item.blobName);
  if (id === undefined) throw invalid(`workiq blob ${i} has no entityId, id or blobName.`);
  const mediaType = str(item.contentType);
  if (mediaType === undefined) throw invalid(`workiq blob ${i} has no contentType.`);
  const uri = firstString(sourceOf(item), item.blobName) ?? id;
  const fields: FieldMap = { contentType: mediaType };
  const sensitivity = label(item.sensitivityLabel);
  if (sensitivity !== undefined) fields.sensitivityLabel = sensitivity;
  const title = firstString(item.title, item.name);
  if (title !== undefined) fields.title = title;
  return {
    id,
    uri,
    bytes: base64Content as string,
    mediaType,
    fields,
    metadata: rest,
    via: "workiq",
    sourceUri: uri,
  };
}

function retrieved(item: Obj, i: number): PutDocument {
  const textKey = ["markdown", "content", "text"].find((k) => typeof item[k] === "string");
  const uri = sourceOf(item);
  const id = firstString(item.entityId, item.id) ?? uri;
  if (id === undefined) throw invalid(`workiq item ${i} has no entityId, id or source URL.`);
  if (textKey === undefined) {
    throw invalid(
      `workiq item ${i} (${id}) has no markdown, content or text, and no base64Content.`,
    );
  }
  const fields: FieldMap = {};
  const sensitivity = label(item.sensitivityLabel);
  if (sensitivity !== undefined) fields.sensitivityLabel = sensitivity;
  const title = firstString(item.title, item.name);
  if (title !== undefined) fields.title = title;
  const metadata: Obj = {};
  for (const [k, v] of Object.entries(item)) {
    if (k === textKey) continue;
    metadata[k] = v;
  }
  const doc: PutDocument = {
    id,
    markdown: item[textKey] as string,
    fields,
    metadata,
    via: "workiq",
  };
  if (uri !== undefined) {
    doc.uri = uri;
    doc.sourceUri = uri;
  }
  return doc;
}

/** IANA's special-purpose IPv4 ranges that are not globally reachable, refused. */
function v4Public(a: number, b: number, c: number): boolean {
  if (a === 0 || a === 10 || a === 127 || a >= 224) return false; // this net, private, loopback, multicast, reserved
  if (a === 100 && b >= 64 && b <= 127) return false; // shared address space
  if (a === 169 && b === 254) return false; // link-local
  if (a === 172 && b >= 16 && b <= 31) return false; // private
  if (a === 192 && b === 168) return false; // private
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return false; // IETF assignments, TEST-NET-1
  if (a === 198 && (b === 18 || b === 19)) return false; // benchmarking
  if (a === 198 && b === 51 && c === 100) return false; // TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return false; // TEST-NET-3
  return true;
}

function v6Groups(ip: string): number[] | undefined {
  let text = ip.split("%")[0] ?? ip;
  const tail = /(\d+\.\d+\.\d+\.\d+)$/.exec(text);
  if (tail !== null) {
    const o = (tail[1] as string).split(".").map(Number);
    text = `${text.slice(0, tail.index)}${(((o[0] as number) << 8) | (o[1] as number)).toString(16)}:${(((o[2] as number) << 8) | (o[3] as number)).toString(16)}`;
  }
  const [head, rest, extra] = text.split("::");
  if (extra !== undefined) return undefined;
  const a = head === "" || head === undefined ? [] : head.split(":");
  const b = rest === undefined || rest === "" ? [] : rest.split(":");
  const fill = rest === undefined ? 0 : 8 - a.length - b.length;
  if (fill < 0 || (rest === undefined && a.length !== 8)) return undefined;
  const groups = [...a, ...Array<string>(fill).fill("0"), ...b].map((g) => Number.parseInt(g, 16));
  return groups.length === 8 && groups.every((g) => Number.isInteger(g)) ? groups : undefined;
}

/** True for an IPv4 or IPv6 address that is globally routable; false for anything else, a malformed address included. */
export function isPublicAddress(ip: string): boolean {
  const kind = isIP(ip);
  if (kind === 4) {
    const [a, b, c] = ip.split(".").map(Number) as [number, number, number];
    return v4Public(a, b, c);
  }
  if (kind !== 6) return false;
  const g = v6Groups(ip);
  if (g === undefined) return false;
  const [g0, g1, g2, g3, g4, g5, g6] = g as [
    number,
    number,
    number,
    number,
    number,
    number,
    number,
  ];
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0xffff) {
    return v4Public(g6 >> 8, g6 & 0xff, (g[7] as number) >> 8);
  }
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) {
    return false; // :: and ::1, and the deprecated IPv4-compatible form
  }
  if ((g0 & 0xfe00) === 0xfc00 || (g0 & 0xffc0) === 0xfe80 || (g0 & 0xff00) === 0xff00)
    return false; // unique local, link-local, multicast
  if ((g0 & 0xffc0) === 0xfec0) return false; // site-local (deprecated)
  // NAT64 (64:ff9b::/96 and the local-use 64:ff9b:1::/48) and 6to4 (2002::/16) reach an IPv4
  // address that a gateway translates, a private one included; refused whatever it embeds.
  if (g0 === 0x64 && g1 === 0xff9b) return false;
  if (g0 === 0x2002) return false;
  if (g0 === 0x2001 && (g1 === 0 || g1 === 0xdb8)) return false; // Teredo, documentation
  if (g0 === 0x2001 && g1 === 2 && g2 === 0) return false; // benchmarking (2001:2::/48)
  if ((g0 & 0xfff0) === 0x3ff0) return false; // documentation (3fff::/20)
  if (g0 === 0x5f00) return false; // SRv6 SIDs (5f00::/16)
  if (g0 === 0x100 && g1 === 0 && g2 === 0 && g3 === 0) return false; // discard-only
  return true;
}

export interface FetchPublicImageOptions {
  /** Resolves a host in place of the system resolver. */
  lookup?: (hostname: string, options: { all: true }) => Promise<LookupAddress[]>;
  limit?: number;
  timeoutMs?: number;
}

/** Downloads an image from a public `https` address and returns it base64. Redirects are not followed. */
export async function fetchPublicImage(
  url: string,
  options: FetchPublicImageOptions = {},
): Promise<string> {
  const limit = options.limit ?? DEFAULT_BODY_LIMIT;
  const timeoutMs = options.timeoutMs ?? 30000;
  const lookup: NonNullable<FetchPublicImageOptions["lookup"]> =
    options.lookup ?? ((h, o) => dns.lookup(h, o));
  const refuse = (why: string) =>
    invalid(`Screenshot ${url} ${why}; a screenshot is fetched only from a public https address.`);
  if (!URL.canParse(url)) throw refuse("is not a URL");
  const u = new URL(url);
  if (u.protocol !== "https:") throw refuse("is not https");
  const hostname = u.hostname.replace(/^\[|\]$/g, "");
  const lower = hostname.toLowerCase();
  if (lower === "localhost" || lower.endsWith(".localhost")) throw refuse("is a local name");
  let address: string;
  let family: number;
  if (isIP(hostname) !== 0) {
    if (!isPublicAddress(hostname)) throw refuse("is not a public address");
    address = hostname;
    family = isIP(hostname);
  } else {
    let found: LookupAddress[];
    try {
      found = await lookup(hostname, { all: true });
    } catch (cause) {
      throw new GroveIndexError("download_failed", `Cannot resolve ${hostname}.`, { cause });
    }
    const first = found[0];
    if (first === undefined || !found.every((a) => isPublicAddress(a.address))) {
      throw refuse("does not resolve to public addresses only");
    }
    address = first.address;
    family = first.family;
  }
  const failed = (message: string, cause?: unknown) =>
    new GroveIndexError(
      "download_failed",
      `${message} (${url}).`,
      cause === undefined ? {} : { cause },
    );
  return new Promise<string>((resolveDownload, rejectDownload) => {
    // A total deadline: a host that trickles bytes never trips a socket idle timeout.
    const deadline = setTimeout(() => {
      reject(failed(`Download timed out after ${timeoutMs} ms`));
      req.destroy();
    }, timeoutMs);
    const resolve = (v: string) => {
      clearTimeout(deadline);
      resolveDownload(v);
    };
    const reject = (e: unknown) => {
      clearTimeout(deadline);
      rejectDownload(e);
    };
    const chunks: Buffer[] = [];
    let size = 0;
    const req = get(
      u,
      {
        ...(isIP(hostname) === 0 && { servername: hostname }),
        lookup: (_h, opts, cb) => {
          const done = cb as (e: null, a: unknown, f?: number) => void;
          if ((opts as { all?: boolean }).all) done(null, [{ address, family }]);
          else done(null, address, family);
        },
      },
      (res) => {
        const status = res.statusCode ?? 0;
        if (status < 200 || status > 299) {
          res.resume();
          reject(failed(`Download answered ${status}`));
          req.destroy();
          return;
        }
        res.on("data", (c: Buffer) => {
          size += c.length;
          if (size > limit) {
            reject(
              new GroveIndexError(
                "payload_too_large",
                `Screenshot ${url} is over the limit of ${limit} bytes.`,
                { details: { url, limit } },
              ),
            );
            req.destroy();
            return;
          }
          chunks.push(c);
        });
        res.on("end", () => resolve(Buffer.concat(chunks).toString("base64")));
        res.on("error", (e) => reject(failed("Download failed", e)));
      },
    );
    req.on("error", (e) => reject(failed("Download failed", e)));
  });
}
