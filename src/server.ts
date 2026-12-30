/** A GroveIndex server: indexes of the contract behind HTTP, with public health probes. */
import { checkDeadline, endedBy, type ReadOptions, readOptions, withDeadline } from "./deadline.ts";
import {
  credentials,
  checkAccessFields,
  type Access,
  type KeyEntry,
  metricsCredentials,
  type MetricsKeyEntry,
  type SigningKeyEntry,
} from "./keys.ts";
import { randomUUID } from "node:crypto";
import type { Server } from "node:http";
import { once } from "node:events";
import { listenSocket } from "./socket.ts";
import { setTimeout as sleep } from "node:timers/promises";
import { createAdaptorServer } from "@hono/node-server";
import { type Context, Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { setCacheLimit } from "./lance-store.ts";
import { defaultBodyBudget, defaultDocumentLimit } from "./memory.ts";
import { LocalIndex } from "./local.ts";
import { LARGE_PUT, queuedPut, Tenant, type TenantOptions } from "./tenant.ts";
import { type BlobSource, readBlob } from "./blob-source.ts";
import type { CollectionInfo } from "./collections.ts";
import type { PutDocument } from "./contract/documents.ts";
import { heldByKind, mediaKinds } from "./held-views.ts";
import { checkFields, type Fields } from "./store.ts";
import type { Index } from "./contract/index-interface.ts";
import type { IngestJobAction, SourceReference } from "./contract/jobs.ts";
import type { IndexStatus, ServerRun } from "./contract/status.ts";
import type { SyncRequest, SyncView } from "./contract/sync.ts";
import { toBase64 } from "./portable.ts";
import { forCaller, GroveIndexError, withoutBucketText } from "./errors.ts";
import { OPENMETRICS } from "./metrics.ts";
import { passOn } from "./pass-on.ts";
import { openForTexts } from "./parser.ts";
import { serverScope } from "./sandbox.ts";
import { ServerMetrics } from "./server-metrics.ts";
import { serverStarted } from "./server-started.ts";
import { lockTimeouts } from "./ledger-lock.ts";
import { failureOf, operate, Operation as Usage, operation, serverTiming } from "./telemetry.ts";
import { modalityOf } from "./indexer.ts";
import { DEFAULT_BODY_LIMIT, resolvedBlob } from "./push.ts";
import { queryCaps, readBodyLimit } from "./query-caps.ts";
import { openApi } from "./openapi.ts";
import { backupRoutes } from "./backup-routes.ts";
import { partRoutes, partsOf } from "./parts-routes.ts";
import { compatible, packageVersion, VERSION_HEADER } from "./version.ts";
import { checkTerms, parseWhere } from "./where.ts";
import type { ViewKind } from "./source.ts";
import {
  CAPABILITIES_PATH,
  COLLECTIONS_PATH,
  FIND_PATH,
  checkBody,
  FIND_SCHEMA,
  OPENAPI_PATH,
  REINDEX_ACTIONS,
  REINDEX_PATH,
  SNAPSHOTS_PATH,
  type Capabilities,
  type Operation,
  type ErrorBody,
  isOperation,
  JOB_ACTIONS,
  REQUEST_SCHEMAS,
  type RequestBodies,
  statusFor,
} from "./wire.ts";

/** How long a request body may pause before the request is refused. */
const BODY_STALL_MS = 30_000;
/** The memory an object or a list of a JSON body takes once read, beside its text. */
const OPENED_BYTES = 64;
/** The same for a key of an object, and for a value in a list or an object. */
const VALUE_BYTES = 24;
/** The same for a value in a list of nothing but numbers. */
const NUMBER_BYTES = 8;

/**
 * Tells of each piece of a JSON body what it takes of the budget: its bytes, and the memory of its
 * values once read. Commas and colons count the values, outside of strings.
 */
function bodyCost(): (chunk: Uint8Array) => number {
  let text = false;
  let escaped = false;
  /** For the innermost open list, how many numbers it has when it has nothing else; or -1. */
  let numbers = -1;
  const outer: number[] = [];
  return (chunk) => {
    let cost = chunk.length;
    /** The innermost list has a value that is no number, so its numbers take as much as others. */
    const other = () => {
      if (numbers > 0) cost += numbers * (VALUE_BYTES - NUMBER_BYTES);
      numbers = -1;
    };
    for (let i = 0; i < chunk.length; i++) {
      const byte = chunk[i]!;
      if (text) {
        if (escaped) escaped = false;
        else if (byte === 0x5c) escaped = true;
        else if (byte === 0x22) text = false;
        continue;
      }
      // The digits, "-" and ".", which most of a list of numbers is.
      if (byte >= 0x2d && byte <= 0x39) continue;
      if (byte === 0x2c) {
        if (numbers < 0) cost += VALUE_BYTES;
        else {
          cost += NUMBER_BYTES;
          numbers++;
        }
      } else if (byte === 0x3a) cost += VALUE_BYTES;
      else if (byte === 0x22) {
        text = true;
        other();
      } else if (byte === 0x5b || byte === 0x7b) {
        cost += OPENED_BYTES;
        other();
        outer.push(numbers);
        numbers = byte === 0x5b ? 0 : -1;
      } else if (byte === 0x5d || byte === 0x7d) numbers = outer.pop() ?? -1;
      // The first letters of true, false and null.
      else if (byte === 0x74 || byte === 0x66 || byte === 0x6e) other();
    }
    return cost;
  };
}

interface Issue {
  code: string;
  path: PropertyKey[];
  keys?: string[];
  errors?: Issue[][];
}

function unrecognized(issues: Issue[]): { path: PropertyKey[]; key: string } | undefined {
  for (const issue of issues) {
    if (issue.code === "unrecognized_keys" && issue.keys?.length)
      return { path: issue.path, key: issue.keys[0] as string };
    const closest = issue.errors?.reduce((best, branch) =>
      branch.length < best.length ? branch : best,
    );
    const found = closest && unrecognized(closest);
    if (found) return found;
  }
  return undefined;
}

/** Names an unknown key when the body has one, so a misspelled option is not silently dropped. */
function invalidBodyMessage(issues: Issue[]): string {
  const found = unrecognized(issues);
  if (!found && issues.some((issue) => issue.path[0] === "perValue"))
    return "perValue requires a field and a positive integer limit.";
  if (!found) return "The request body is not valid.";
  const where = found.path.length > 0 ? ` at ${found.path.join(".")}` : "";
  return `Unknown key "${found.key}"${where ? where : " in the request body"}.`;
}

/** A publish that took longer than this gets a line in the log. */
const SLOW_PUBLISH_MS = 2_000;

export interface ServerOptions
  extends Omit<
    TenantOptions,
    "onStep" | "onDamage" | "onUndeleted" | "onBeside" | "onUpkeep" | "onPublished"
  > {
  keys: KeyEntry[];
  signingKeys?: SigningKeyEntry[];
  /** Credentials for `/metrics`, which no other credential opens. */
  metricsKeys?: MetricsKeyEntry[];
  tokenLifetimeCeilingS?: number;
  /** How far ahead of this clock a token's `iat` may be, in seconds; 60 when absent. */
  clockSkewS?: number;
  socket?: string;
  /** @internal Arms automatic shutdown once the starter has connected or gone away. */
  shared?: {
    armed: Promise<void>;
    stop(): void;
    open?(
      collection: string,
      fields: Fields,
      attach: (index: Index) => Promise<void>,
    ): Promise<void>;
  };
  host?: string;
  /** False opens no port; the caller passes requests to the server's `fetch`. */
  listen?: boolean;
  /** Takes each log line, one JSON object without a line break; stdout when absent. */
  log?: (line: string) => unknown;
  /** 0 picks any free port. */
  port?: number;
  /** The largest request body in bytes; 256 MiB when absent. */
  bodyLimit?: number;
  /** The bytes LanceDB's caches may hold in this process; a quarter of the memory the process may use when absent. */
  cacheLimit?: number;
  /** The most bytes of request bodies held at once; an eighth of the memory the process may use when absent. */
  bodyBudget?: number;
  /** How long `close()` waits for the requests and the jobs' documents in progress, in milliseconds; 20000 when absent. */
  stopTimeoutMs?: number;
  /**
   * Told when the server found its index damaged and the index's copy in a bucket, which has every
   * answered save, can repair it. The server answers `unavailable` from then on: close it and start
   * it again, and the start restores every file. Without this the server goes on with the damage.
   */
  onDamaged?: () => void;
  /**
   * Told when the index went back to a snapshot. The server answers `unavailable` from then on:
   * close it and start it again, and the start makes the folder what was restored. Without this a
   * restore is refused.
   */
  onRestored?: () => void;
  /** What is known of this server's own run. `status` answers it, and a region that was not wanted is logged. */
  run?: ServerRun;
}

/** What `startServer` returns: a server in this process. */
export interface RunningServer {
  /** Where it listens; `http://localhost` for a local socket or when it does not listen. */
  url: string;
  /** Answers one request in this process, as a request to `url` is answered. */
  fetch(request: Request): Promise<Response>;
  /**
   * Opens the stores and loads the query models, after which `/readyz` answers 200 and the waiting
   * jobs go on. Fails with what keeps the server from being ready; call it again to retry.
   */
  warm(): Promise<void>;
  /** Makes a follower whose saves wait for the copy the writer of that copy. `/writez` then answers 200. */
  takeOver(): Promise<void>;
  close(): Promise<void>;
}

/** Warms the server until that succeeds, with a growing pause, and says why when it does not. */
export async function keepWarming(
  server: Pick<RunningServer, "warm">,
  say: (reason: string) => void,
  signal: AbortSignal,
): Promise<void> {
  let said = "";
  for (let pause = 1000; !signal.aborted; pause = Math.min(60_000, 2 * pause)) {
    try {
      return await server.warm();
    } catch (error) {
      const { message } = error as Error;
      if (message !== said) say(message);
      said = message;
    }
    await sleep(pause, undefined, { signal, ref: false }).catch(() => {});
  }
}

const rules = {
  warm: "metadata",
  find: "row",
  outliers: "row",
  get: "row",
  list: "row",
  media: "row",
  status: "metadata",
  describe: "metadata",
  "example-vector": "metadata",
  sync: "write",
  pending: "write",
  "held-views": "write",
  "held-documents": "row",
  put: "write",
  patch: "write",
  remove: "write",
} satisfies Record<Operation, "row" | "metadata" | "write">;

function permits(key: Access, op: string, collection: string) {
  if (key.collections && !key.collections.includes(collection)) return false;
  const rule = isOperation(op) ? rules[op] : "write";
  return (
    rule === "row" ||
    (!key.token && !key.baseFilter && (rule === "metadata" || key.scope === "write"))
  );
}

/** Whether a view is sent as its hash and media type alone, for the blob source to fill in. */
const byteless = (v: SyncView): boolean =>
  v.mediaType !== undefined &&
  v.vectors === undefined &&
  mediaKinds.every((kind) => v[kind] === undefined);

function blobKindOf(kind: ViewKind | undefined) {
  const input = modalityOf(kind);
  return input === "text" ? "image" : input;
}

/** The most bytes of one document an index takes. */
const documentLimit = (index: Index): number =>
  index instanceof LocalIndex ? index.documentLimit : defaultDocumentLimit();

/** Reads at most `maxBytes` of a blob: a larger one is refused as it arrives. */
async function readView(
  source: BlobSource,
  p: { id: string; view: string; sha256: string },
  maxBytes: number,
): Promise<Uint8Array> {
  checkDeadline();
  const signal = readOptions().signal ?? AbortSignal.any([]);
  const bytes = await readBlob(source, p, { maxBytes, signal });
  checkDeadline();
  return bytes;
}

async function resolvePut(
  documents: (PutDocument | SourceReference)[],
  source: BlobSource | undefined,
  limit: number,
): Promise<PutDocument[]> {
  const resolved: PutDocument[] = [];
  for (const doc of documents) {
    if (!("sha256" in doc)) {
      resolved.push(doc as PutDocument);
      continue;
    }
    if (!source) {
      throw new GroveIndexError("invalid_input", "Putting media by hash requires a blob source.");
    }
    const { sha256, ...rest } = doc;
    const bytes = await readView(source, { id: doc.id, view: "", sha256 }, limit);
    const document = { ...rest, bytes: toBase64(bytes), [resolvedBlob]: true };
    resolved.push(document);
  }
  return resolved;
}

/**
 * The request with a way to read each byte-less view from the source, which checks it against its
 * hash. A view is read when its document's turn comes, so a request holds one at a time.
 */
async function resolveViews(
  request: SyncRequest,
  index: Index,
  source: BlobSource,
  limit: number,
): Promise<SyncRequest> {
  if (!request.documents.some((d) => d.content?.views.some(byteless))) return request;
  const held = await heldByKind(
    index,
    request.documents,
    (v, kind) => byteless(v) && blobKindOf(v.kind) === kind,
  );
  return {
    ...request,
    documents: request.documents.map((d) => {
      if (d.content === undefined) return d;
      // A document's views together take no more than a document may.
      let left = limit;
      return {
        ...d,
        content: {
          ...d.content,
          views: d.content.views.map((v) => {
            if (!byteless(v) || held[blobKindOf(v.kind)].has(v.sha256)) return v;
            const { mediaType: _mediaType, ...view } = v;
            return {
              ...view,
              kind: v.kind ?? blobKindOf(v.kind),
              read: async () => {
                const bytes = await readView(
                  source,
                  { id: d.id, view: v.view, sha256: v.sha256 },
                  left,
                );
                left -= bytes.length;
                return bytes;
              },
            };
          }),
        },
      };
    }),
  };
}

/** What a request asks for, as logged: a path outside the API is never repeated. */
function asked(path: string, method = "POST") {
  if (path === CAPABILITIES_PATH) return { operation: "capabilities" };
  if (path === COLLECTIONS_PATH) return { operation: "collections" };
  if (path === "/mcp") return { operation: "mcp" };
  if (path === FIND_PATH) return { operation: "find" };
  if (path === OPENAPI_PATH) return { operation: "openapi" };
  const [, name, rest = ""] = /^\/v1\/(?:collections\/([^/]+)\/)?(.+)$/.exec(path) ?? [];
  const [op = "", second = "", action] = rest.split("/");
  const collection = name === undefined ? undefined : decoded(name);
  if (name === undefined && op === "snapshots")
    return {
      operation:
        method === "GET"
          ? "snapshots"
          : `${rest.endsWith("/restore") ? "restore" : method === "POST" ? "take" : "delete"}-snapshot`,
    };
  if (op === "jobs")
    return {
      operation: (JOB_ACTIONS as readonly string[]).includes(action ?? "")
        ? `job-${action}`
        : "job",
      collection,
    };
  if (name === undefined && op === "reindex")
    return { operation: REINDEX_ACTIONS.some((a) => a === second) ? `reindex-${second}` : op };
  if (name !== undefined && op === "parts")
    return { operation: method === "PUT" ? "put-part" : "part", collection };
  return { operation: name !== undefined && isOperation(op) ? op : "unknown", collection };
}

function decoded(name: string) {
  try {
    return decodeURIComponent(name);
  } catch {
    return;
  }
}

const REASONS = {
  starting: "The server has not opened its index yet.",
  models: "The models are not loaded yet.",
  store: "The index cannot be read where it is kept.",
  restored: "The index was restored from its copy after damage and is being read.",
};

/** What keeps a server from being ready: one of the reasons above, or the error a search would get. */
async function notReady(
  tenant: Tenant,
): Promise<{ reason?: keyof typeof REASONS; error: GroveIndexError } | undefined> {
  const waiting = (reason: keyof typeof REASONS) => ({
    reason,
    error: new GroveIndexError("unavailable", REASONS[reason]),
  });
  if (tenant.indexes.size === 0) return waiting("starting");
  try {
    return await tenant.turned(async () => {
      for (const index of tenant.indexes.values()) {
        const reason =
          index instanceof LocalIndex
            ? await index.unready()
            : (await index.ready?.())
              ? undefined
              : "store";
        if (reason) return waiting(reason);
      }
      return undefined;
    });
  } catch (error) {
    if (error instanceof GroveIndexError) return { error };
    return { error: new GroveIndexError("internal", "The index could not be read.") };
  }
}

function errorBody(e: GroveIndexError): ErrorBody {
  const op = operation();
  if (op) {
    op.outcome = e.code;
    op.lockHolder = lockTimeouts.get(e);
    op.folder = forCaller(e).folder;
  }
  return bodyOf(e);
}

type ReadOperation = Exclude<Operation, "sync" | "put" | "patch" | "remove">;
type Asked = Context<{ Variables: { tenant: Tenant; key: Access } }>;

/** The spaces a caller searches in, which it needs to combine results with another index's. */
async function spacesOf(tenant: Tenant, collection: string) {
  const { spaces } = await tenant.indexes.get(collection)!.describe(readOptions());
  return spaces.map(({ id, revision }) => ({ id, revision }));
}

const bodyOf = (e: GroveIndexError): ErrorBody => ({ error: forCaller(e).error });

/** The status for a key that does not run the server: that the bucket fails, not what it says. */
function statusWithoutBucketText(status: IndexStatus): IndexStatus {
  const plain = <T extends { error?: { code: string; message: string } }>(part: T): T =>
    part.error ? { ...part, error: withoutBucketText(part.error) } : part;
  return {
    ...status,
    ...(status.copy && { copy: plain(status.copy) }),
    ...(status.backup && { backup: plain(status.backup) }),
  };
}

const bearer = (header = "") => /^Bearer (.+)$/i.exec(header)?.[1] ?? "";

export async function startServer(o: ServerOptions): Promise<RunningServer> {
  if (
    o.socket !== undefined &&
    (!o.socket ||
      o.socket.includes("\0") ||
      o.host !== undefined ||
      o.port !== undefined ||
      o.listen === false)
  ) {
    throw new GroveIndexError(
      "invalid_input",
      "Supply a socket name without host, port or listen: false.",
    );
  }
  const authenticate = credentials(o.keys, o.signingKeys, o.tokenLifetimeCeilingS, o.clockSkewS);
  const limit = o.bodyLimit ?? DEFAULT_BODY_LIMIT;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > DEFAULT_BODY_LIMIT) {
    throw new GroveIndexError(
      "invalid_input",
      `bodyLimit must be an integer from 1 to ${DEFAULT_BODY_LIMIT} bytes.`,
    );
  }
  const budget = o.bodyBudget ?? defaultBodyBudget();
  if (!Number.isSafeInteger(budget) || budget < 1) {
    throw new GroveIndexError("invalid_input", "bodyBudget must be a positive integer of bytes.");
  }
  const stopTimeoutMs = o.stopTimeoutMs ?? 20000;
  if (!Number.isSafeInteger(stopTimeoutMs) || stopTimeoutMs < 0 || stopTimeoutMs > 600000) {
    throw new GroveIndexError(
      "invalid_input",
      "stopTimeoutMs must be an integer from 0 to 600000 milliseconds.",
    );
  }
  const timeout = o.documentTimeoutMs;
  if (
    timeout !== undefined &&
    (!Number.isSafeInteger(timeout) || timeout < 1 || timeout > 600000)
  ) {
    throw new GroveIndexError(
      "invalid_input",
      "documentTimeoutMs must be an integer from 1 to 600000 milliseconds.",
    );
  }
  const scraper = metricsCredentials(o.metricsKeys);
  const metrics = new ServerMetrics();
  const print = o.log ?? ((line: string) => void process.stdout.write(`${line}\n`));
  const log = (entry: Record<string, unknown>) =>
    print(JSON.stringify({ time: new Date().toISOString(), ...entry }));
  if (o.run?.wantedRegion) log({ event: "elsewhere", ...o.run });
  setCacheLimit(o.cacheLimit);
  /** Set once the server only waits for its end, to be started again. */
  let repairing = false;
  let restored = false;
  const restarts = () =>
    new GroveIndexError(
      "unavailable",
      restored
        ? "The index goes back to a snapshot. The server starts again with it."
        : "The index was found damaged. The server starts again and restores it from its copy.",
      { hint: "Send the request again in a moment." },
    );
  const tenantOptions: TenantOptions = {
    ...o,
    onDamage: async (table, repair) => {
      repairing = o.onDamaged !== undefined && ((await repair?.()) ?? false);
      const message = repairing
        ? "A file of the index is missing or unreadable. The server ends, and its next start restores the index from its copy."
        : "A file of the index is missing or unreadable. The status says what to do.";
      log({ event: "damaged", table, repair: repairing, message });
      if (repairing) o.onDamaged!();
    },
    onUndeleted: (error) => log({ event: "undeleted", failure: failureOf(error) }),
    onBeside: (stage) => metrics.beside(stage),
    onUpkeep: (ms, work) =>
      log({
        event: "upkeep",
        latencyMs: Math.round(ms),
        work: work.map(
          ({ kind, table, column, startedAt, ms, behind, failed, failure, message }) => ({
            kind,
            table,
            column,
            startedAt,
            latencyMs: Math.round(ms),
            behind,
            message,
            failed,
            failure,
          }),
        ),
      }),
    onPublished: ({ ms, tries, files, bytes, largest, failed }) => {
      if (ms <= SLOW_PUBLISH_MS) return;
      log({
        event: "publish",
        latencyMs: Math.round(ms),
        tries: tries > 1 ? tries : undefined,
        files,
        bytes,
        largest,
        failed,
      });
    },
    onStep: (collection, job, op) => {
      metrics.step(op);
      log({
        event: "step",
        tenant: "default",
        job,
        collection,
        latencyMs: Math.round(op.ms),
        computeS: Math.round(op.computeMs) / 1000,
        outcome: op.outcome,
        failure: op.failure,
        usage: op.usage,
      });
    },
  };
  const tenant = await Tenant.open({
    ...tenantOptions,
    sharedFolder: !!o.shared?.open && !o.mcpSync,
  });
  const forbidden = () => fail("forbidden", "The key does not permit this request.", 403);
  const fail = (code: GroveIndexError["code"], message: string, status: number, details = {}) =>
    Response.json(errorBody(new GroveIndexError(code, message, { details })), { status });

  const app = new Hono<{ Variables: { tenant: Tenant; key: Access } }>();
  let inProgress = 0;
  let stopping = false;
  let idle: (() => void) | undefined;
  app.use("*", async (c, next) => {
    if (stopping || repairing || restored) {
      const why =
        repairing || restored
          ? restarts()
          : new GroveIndexError("unavailable", "The server is stopping.");
      return c.json(errorBody(why), 503, { Connection: "close" });
    }
    inProgress++;
    try {
      await next();
    } finally {
      if (--inProgress === 0 && sending === 0) idle?.();
    }
  });
  app.get("/healthz", (c) => c.body(null, 200));
  app.get("/metrics", async (c) => {
    if (!scraper(bearer(c.req.header("authorization"))))
      return fail("unauthorized", "The metrics credential is missing or wrong.", 401);
    const text = await operate(new Usage(), () => metrics.text(tenant));
    return c.body(text, 200, { "Content-Type": OPENMETRICS });
  });
  // Whether this server takes saves: one that follows a copy, or lost its copy to another, does not.
  app.get("/writez", (c) => c.body(null, tenant.writes ? 200 : 503));
  const mediaLoading = new WeakSet<LocalIndex>();
  /**
   * Once the server is ready: loads what embeds pictures and sound, beside the first searches. Only
   * a save, or a search by a picture or a sound, needs it. What fails here fails again for that one.
   */
  const loadMedia = () => {
    for (const index of tenant.indexes.values()) {
      if (!(index instanceof LocalIndex) || mediaLoading.has(index)) continue;
      mediaLoading.add(index);
      void index.warmMedia().catch(() => {});
    }
  };
  // What kept the server from being ready at the last probe, so that the log has one line for it.
  let unready: string | undefined;
  app.get("/readyz", async (c) => {
    const why = await operate(new Usage(), () => notReady(tenant));
    const reason = why && (why.reason ?? why.error.code);
    if (reason && reason !== unready) log({ event: "unready", reason, message: why.error.message });
    unready = reason;
    if (!why) {
      tenant.begin();
      loadMedia();
      return c.body(null, 200);
    }
    // The probe needs no key, so it answers a fixed sentence: the error's own words go to the log.
    const sentence = why.reason ? REASONS[why.reason] : "The index cannot be searched as it is.";
    const message = `${sentence} The log says more.`;
    return c.json(
      { error: { code: why.error.code, message, details: {} } } satisfies ErrorBody,
      503,
    );
  });
  app.use("*", async (c, next) => {
    const op = new Usage();
    const { operation: name, collection } = asked(c.req.path, c.req.method);
    op.work = name;
    const requestId = randomUUID();
    // Body middleware can replace the request. Keep the original signal to detect a hangup.
    const { signal } = c.req.raw;
    await operate(op, next);
    const disconnected = signal.aborted && !tenant.ending.signal.aborted;
    if (disconnected) op.outcome = "client_closed";
    const key = c.var.key as Access | undefined;
    metrics.request(name, op);
    c.res.headers.set("X-Request-Id", requestId);
    c.res.headers.set("Server-Timing", serverTiming(op, op.ms));
    c.res.headers.set(VERSION_HEADER, packageVersion);
    log({
      event: "request",
      requestId,
      tenant: "default",
      keyId: key?.keyId,
      kid: key?.kid,
      sub: key?.sub,
      jti: key?.jti,
      operation: name,
      // A collection the server does not have is the caller's own text.
      collection: collection && tenant.indexes.has(collection) ? collection : undefined,
      collections: op.collections,
      hits: op.hits,
      latencyMs: Math.round(op.ms),
      status: disconnected ? 499 : c.res.status,
      outcome: op.outcome,
      folder: op.folder,
      failure: disconnected ? undefined : op.failure,
      lockHolder: disconnected ? undefined : op.lockHolder,
      usage: op.usage,
    });
  });
  app.use("*", async (c, next) => {
    const client = c.req.header(VERSION_HEADER);
    if (client === undefined || compatible(client, packageVersion)) return next();
    return fail("version_unsupported", "The server speaks another version of the contract.", 409, {
      server: packageVersion,
    });
  });
  app.use("*", async (c, next) => {
    const key = await authenticate(bearer(c.req.header("authorization")));
    if (key === "token_expired") return fail(key, "The token has expired.", 401);
    if (!key) {
      return c.json(
        errorBody(
          new GroveIndexError("unauthorized", "The API key is missing or wrong.", {
            hint: "Send the key as `Authorization: Bearer <key>`.",
          }),
        ),
        401,
      );
    }
    c.set("key", key);
    c.set("tenant", tenant);
    await endedBy(tenant.ending.signal, () =>
      serverScope(next, { timeoutMs: o.documentTimeoutMs }),
    );
  });
  app.use("/v1/collections/:collection/:op", async (c, next) => {
    if (!permits(c.var.key, c.req.param("op"), c.req.param("collection"))) return forbidden();
    await next();
  });
  app.use("/v1/collections/:collection/jobs/*", async (c, next) => {
    if (!permits(c.var.key, "jobs", c.req.param("collection"))) return forbidden();
    await next();
  });
  // What concerns the whole index is for a credential that is held to no part of it.
  for (const path of [
    "/v1/jobs/*",
    `${REINDEX_PATH}/*`,
    SNAPSHOTS_PATH,
    `${SNAPSHOTS_PATH}/*`,
    "/mcp",
  ])
    app.use(path, async (c, next) => {
      const key = c.var.key;
      if (key.scope !== "write" || key.baseFilter || key.collections) return forbidden();
      await next();
    });
  for (const path of [CAPABILITIES_PATH, COLLECTIONS_PATH]) {
    app.use(path, async (c, next) => {
      if (c.var.key.token || c.var.key.baseFilter) return forbidden();
      await next();
    });
  }
  let held = 0;
  const bodyStalled = () =>
    new GroveIndexError("invalid_input", "The request body stopped arriving.", {
      details: { waitedMs: BODY_STALL_MS },
    });
  const overBudget = () =>
    new GroveIndexError(
      "quota_exceeded",
      "The server holds as many request bodies as it may; try again shortly.",
      { details: { retryAfterMs: 1000, budget } },
    );
  const overWhole = () =>
    new GroveIndexError(
      "payload_too_large",
      `The request body takes more than the budget of ${budget} bytes to read.`,
      { details: { limit: budget } },
    );
  app.use("*", async (c, next) => {
    const raw = c.req.raw;
    if (!raw.body) return next();
    // Bytes count as they arrive, so that a request holds what it sent and not what it declared.
    let counted = 0;
    // A part is written to the disk as it is.
    const part = /^(put-)?part$/.test(asked(c.req.path, c.req.method).operation);
    const costOf = part ? (chunk: Uint8Array) => chunk.length : bodyCost();
    let stalled: NodeJS.Timeout | undefined;
    const counter = new TransformStream<Uint8Array, Uint8Array>({
      start(controller) {
        stalled = setTimeout(() => controller.error(bodyStalled()), BODY_STALL_MS).unref();
      },
      flush() {
        clearTimeout(stalled);
      },
      transform(chunk, controller) {
        stalled?.refresh();
        const cost = costOf(chunk);
        if (counted + cost > budget) return controller.error(overWhole());
        if (held + cost > budget) return controller.error(overBudget());
        held += cost;
        counted += cost;
        controller.enqueue(chunk);
      },
    });
    c.req.raw = new Request(raw, {
      body: raw.body.pipeThrough(counter),
      duplex: "half",
    } as RequestInit);
    try {
      await next();
    } finally {
      clearTimeout(stalled);
      held -= counted;
    }
  });
  const capped = (maxSize: number) =>
    bodyLimit({
      maxSize,
      onError: () =>
        fail("payload_too_large", `The request body is over the limit of ${maxSize} bytes.`, 413, {
          limit: maxSize,
        }),
    });
  const most = Math.min(limit, budget);
  const forWrites = capped(most);
  const forReads = capped(Math.min(most, readBodyLimit(queryCaps(o.queryCaps))));
  app.use("*", (c, next) => {
    const { scope, baseFilter } = c.var.key;
    return (scope === "write" && !baseFilter ? forWrites : forReads)(c, next);
  });
  const openShared = o.shared?.open;
  if (openShared) {
    app.post("/shared/open", async (c) => {
      const key = c.var.key;
      if (key.scope !== "write" || key.baseFilter || key.collections || key.token)
        return forbidden();
      const { collection, fields } =
        (await c.req.json<{ collection?: string; fields?: Fields } | null>()) ?? {};
      if (
        typeof collection !== "string" ||
        !fields ||
        typeof fields !== "object" ||
        Array.isArray(fields)
      )
        return fail("invalid_input", "Expected a collection and its fields.", 400);
      checkFields(fields);
      await tenant.queued(() =>
        openShared(collection, fields, (index) => tenant.attach(collection, index, tenantOptions)),
      );
      return c.json({});
    });
  }
  // A server that stands by answers searches. What only the writer knows or does goes to it.
  app.use("*", async (c, next) => {
    const { operation: op } = asked(c.req.path, c.req.method);
    const passes =
      tenant.standsBy &&
      (isOperation(op)
        ? rules[op] === "write" || op === "held-documents"
        : /^(job|(put-)?part$|mcp$|((take|delete|restore)-)?snapshots?$|reindex)/.test(op));
    return passes ? passOn(c.req.raw, tenant.writer, tenant.peers) : next();
  });
  app.on("GET", [CAPABILITIES_PATH, COLLECTIONS_PATH, REINDEX_PATH], async (c) => {
    const value = c.req.query("deadlineMs");
    if (value !== undefined && !/^\d+$/.test(value)) {
      return fail("invalid_input", "deadlineMs must be a nonnegative integer.", 400);
    }
    const deadlineMs = value === undefined ? undefined : Number(value);
    return withDeadline({ deadlineMs, signal: c.req.raw.signal }, async () => {
      if (c.req.path === REINDEX_PATH) return c.json(await c.var.tenant.reindex(readOptions()));
      if (c.req.path === CAPABILITIES_PATH) {
        return c.json({
          version: packageVersion,
          resolvesHashes: c.var.tenant.blobs !== undefined,
        } satisfies Capabilities);
      }
      return c.var.tenant.read(async () => {
        // A served collection is counted in its own index's table layout; any other, in the
        // first served index's that lists it.
        const byName = new Map<string, CollectionInfo>();
        const allowed = c.var.key.collections;
        for (const [name, index] of c.var.tenant.indexes) {
          for (const info of await index.collections(readOptions())) {
            if (allowed && !allowed.includes(info.name)) continue;
            if (info.name === name || !byName.has(info.name)) byName.set(info.name, info);
          }
        }
        const collections = [...byName.values()].sort((a, b) =>
          a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
        );
        return c.json({ collections });
      });
    });
  });
  const refuseFollower = () => {
    if (tenant.follows)
      throw new GroveIndexError(
        "store_locked",
        "This server follows an index's copy and takes no writes.",
        {
          hint: "Send writes to the server that writes the index.",
        },
      );
  };
  app.post(`${REINDEX_PATH}/:action`, async (c) => {
    const action = REINDEX_ACTIONS.find((known) => known === c.req.param("action"));
    if (!action) return fail("not_found", "No such route.", 404);
    refuseFollower();
    return c.json(await c.var.tenant.controlReindex(action));
  });
  const jobs = async (
    c: { var: { tenant: Tenant } },
    id: string,
    collection?: string,
    action = "",
  ) => {
    const known = (JOB_ACTIONS as readonly string[]).includes(action);
    if (action && !known) return fail("not_found", "No such route.", 404);
    const found = await c.var.tenant.job(
      id,
      collection,
      action ? (action as IngestJobAction) : undefined,
    );
    return found ? Response.json(found) : fail("not_found", "No such job.", 404, { job: id });
  };
  for (const root of ["/v1/jobs/:id", "/v1/collections/:collection/jobs/:id"] as const) {
    app.get(root, (c) => jobs(c, c.req.param("id"), c.req.param("collection" as never)));
    app.post(`${root}/:action`, (c) =>
      jobs(c, c.req.param("id")!, c.req.param("collection" as never), c.req.param("action")!),
    );
  }
  /** Answers a read of the named collections, each served and permitted. */
  const answerRead = async (c: Asked, op: ReadOperation, names: string[], body: unknown) => {
    const { tenant } = c.var;
    const raw = tenant.indexes.get(names[0]!)!;
    const index = tenant.served(raw, raw.format?.bind(raw));
    const { deadlineMs } = body as ReadOptions;
    return withDeadline({ deadlineMs, signal: c.req.raw.signal }, async () => {
      const key = c.var.key;
      const access = key.baseFilter?.map((term) => ({ ...term, access: true }));
      const { where, filter } = body as Pick<RequestBodies["find"], "where" | "filter">;
      if (access || where !== undefined || filter?.length) {
        for (const name of names) {
          const target = tenant.indexes.get(name);
          if (!target) continue;
          const { fields } = await tenant
            .served(target, target.format?.bind(target))
            .describe(readOptions());
          if (access) {
            try {
              checkAccessFields(key, fields);
            } catch (e) {
              if (key.token && e instanceof GroveIndexError)
                return fail("unauthorized", "Invalid token.", 401);
              throw e;
            }
          }
          try {
            // Local where resolution also discovers sidecars, including those on hidden rows.
            if (where !== undefined) parseWhere(where, fields);
            if (filter) checkTerms(filter, fields);
          } catch (e) {
            // The hint lists the fields, which this caller cannot ask for either.
            if (e instanceof GroveIndexError && !permits(key, "describe", name))
              throw new GroveIndexError("invalid_input", e.message, { details: e.details });
            throw e;
          }
        }
      }

      const options = readOptions();
      const request = {
        ...(body as object),
        ...options,
        ...(access && { filter: [...access, ...(filter ?? [])] }),
      } as never;
      switch (op) {
        case "warm":
          return c.json(await index.warm(options));
        case "describe": {
          const partLimit = tenant.standsBy
            ? Math.min(documentLimit(raw), most)
            : (await partsOf(raw, most))?.partLimit;
          return c.json({
            ...(await index.describe(options)),
            ...(o.shared && { embedWords: o.embedWords !== false }),
            ...(partLimit !== undefined && { partLimit }),
          });
        }
        case "status": {
          const status = await index.status(request);
          const { scope, collections } = c.var.key;
          return c.json({
            ...(scope === "write" && !collections ? status : statusWithoutBucketText(status)),
            ...(o.run && { server: o.run }),
            ...(o.shared && { shared: { pid: process.pid } }),
          });
        }
        case "pending":
          return c.json(await index.pending(request));
        case "held-views":
          return c.json(await index.heldViews(request));
        case "held-documents":
          return c.json(await index.heldDocuments(request));
        case "find": {
          const result = await tenant.findCollections(names, request);
          // A collection's head and freshness reflect writes outside the visible set.
          return c.json(
            access
              ? {
                  hits: result.hits,
                  nextCursor: result.nextCursor,
                  merge: result.merge,
                  spacesLeftOut: result.spacesLeftOut,
                  fresh: false,
                  indexes: await Promise.all(
                    result.indexes.map(async ({ collection, backend }) => ({
                      collection,
                      backend,
                      fresh: false,
                      builtFrom: null,
                      spaces: await spacesOf(tenant, collection),
                    })),
                  ),
                }
              : result,
          );
        }
        case "get":
          return c.json(await index.get(request));
        case "list":
          return c.json(await index.list(request));
        case "media": {
          const media = request as RequestBodies["media"];
          if (!tenant.blobs || !(await index.hasMedia?.(media))) {
            return fail("not_found", "No such media.", 404);
          }
          checkDeadline();
          const bytes = await readBlob(tenant.blobs, { sha256: media.sha256 });
          checkDeadline();
          return new Response(new Uint8Array(bytes), {
            headers: { "Content-Type": "application/octet-stream" },
          });
        }
        case "example-vector": {
          const { example, space, embedQuery, filter } = request as RequestBodies["example-vector"];
          return c.json({
            vector: await index.exampleVector(example, space, { ...options, embedQuery, filter }),
          });
        }
        case "outliers":
          return c.json(await index.outliers(request));
      }
    });
  };

  const parsed = async (c: Asked): Promise<{ json: unknown } | { refused: Response }> => {
    const text = await c.req.text();
    try {
      return { json: text === "" ? {} : JSON.parse(text) };
    } catch (e) {
      return {
        refused: fail("invalid_input", "The request body is not valid JSON.", 400, {
          reason: (e as Error).message,
        }),
      };
    }
  };
  const invalidBody = (issues: Issue[]) =>
    fail("invalid_input", invalidBodyMessage(issues), 400, { issues });
  const unknownCollection = (collection: string) =>
    fail("not_found", `No collection "${collection}" is served here.`, 404, { collection });
  partRoutes(
    app,
    (c, collection) => permits(c.var.key, "sync", collection),
    forbidden,
    (c, error) => c.json(errorBody(error), 400),
    Math.min(limit, budget),
  );
  backupRoutes(
    app,
    () => tenant.backups,
    async (id, bringBack) => {
      if (!o.onRestored)
        throw new GroveIndexError("invalid_input", "This server cannot restore a snapshot.", {
          hint: "Its program does not start it again. `gidx serve` does, under what restarts it.",
        });
      const { ended, ...begun } = await tenant.restore(id, { bringBack });
      void ended.then(
        () => {
          restored = true;
          const message = "The server ends, and its next start has the index as it was restored.";
          log({ event: "restored", restore: begun.id, snapshot: begun.snapshot, message });
          o.onRestored!();
        },
        (error) => log({ event: "restore-failed", restore: begun.id, failure: failureOf(error) }),
      );
      return begun;
    },
  );
  app.get(OPENAPI_PATH, (c) => c.json(openApi()));
  app.post(FIND_PATH, async (c) => {
    const read = await parsed(c);
    if ("refused" in read) return read.refused;
    const checked = checkBody(FIND_SCHEMA, read.json);
    if (checked.issues) return invalidBody(checked.issues);
    const { collections, ...query } = checked.data;
    if (collections.some((name) => !permits(c.var.key, "find", name))) return forbidden();
    const unknown = collections.find((name) => !c.var.tenant.indexes.has(name));
    if (unknown !== undefined) return unknownCollection(unknown);
    const op = operation();
    if (op) op.collections = collections;
    return answerRead(c, "find", collections, query);
  });
  app.post("/v1/collections/:collection/:op", async (c) => {
    const collection = c.req.param("collection");
    const op = c.req.param("op");
    const tenant = c.var.tenant;
    const raw = tenant.indexes.get(collection);
    if (raw === undefined) {
      return unknownCollection(collection);
    }
    if (!isOperation(op)) {
      return fail("not_found", `Unknown operation "${op}".`, 404, { op });
    }
    const read = await parsed(c);
    if ("refused" in read) return read.refused;
    const { json } = read;
    if (op === "find" && typeof json === "object" && json !== null && "collections" in json)
      return fail("invalid_input", `Name several collections in a POST to ${FIND_PATH}.`, 400);
    if (op === "put" && typeof json === "object" && json !== null) {
      const sent = (json as { documents?: unknown }).documents;
      for (const d of Array.isArray(sent) ? sent : [sent]) {
        if (typeof d === "object" && d !== null && "file" in d) {
          return fail(
            "invalid_input",
            "The server reads no path a request names; send the file's bytes or markdown.",
            400,
            { id: (d as { id?: unknown }).id },
          );
        }
      }
    }
    const checked = checkBody<RequestBodies[typeof op]>(REQUEST_SCHEMAS[op], json);
    if (checked.issues) return invalidBody(checked.issues);
    // Even configuration-only reads must check the root, inside the tenant's read slot.
    const format = raw.format?.bind(raw);
    const writes = op === "sync" || op === "put" || op === "patch" || op === "remove";
    if (writes) refuseFollower();
    if (format && writes) {
      await tenant.write(raw, format);
    }
    // Validated above; the schemas mirror the contract's request types.
    const index = tenant.served(raw, format);
    const body = checked.data;
    switch (op) {
      case "sync": {
        const { blobs } = tenant;
        const sync = body as RequestBodies["sync"];
        const { collections: own } = c.var.key;
        if (sync.rebuild && own && raw instanceof LocalIndex && (await raw.rebuildTakes(own)))
          throw new GroveIndexError(
            "forbidden",
            "This rebuild starts other collections over as well: it needs a write key for all of them.",
          );
        const request =
          blobs === undefined ? sync : await resolveViews(sync, index, blobs, documentLimit(raw));
        const result = await index.sync(request);
        return c.json(result, "job" in result ? 202 : 200);
      }
      case "put": {
        const { documents, client, transcriber, job, runId } = body as RequestBodies["put"];
        const options = {
          ...(client && { client }),
          ...(transcriber !== undefined && { transcriber }),
        };
        const given = [documents].flat().map((d) => {
          if (!("sha256" in d)) return d;
          const { view: _view, ...rest } = d;
          return rest;
        });
        const large = given.length >= LARGE_PUT && raw instanceof LocalIndex && raw.durable;
        if (job || runId !== undefined || large || given.some((d) => "url" in d)) {
          const { job } = await index.submit({
            documents: given,
            ...options,
            ...(runId !== undefined && { runId }),
          });
          return c.json(queuedPut(job), 202);
        }
        const resolved = await resolvePut(given, tenant.blobs, documentLimit(raw));
        const result = await index.put(resolved, options);
        return c.json(result, "job" in result ? 202 : 200);
      }
      case "patch": {
        const request = body as RequestBodies["patch"];
        return c.json(
          await index.patch(
            "ids" in request ? request.ids : { filter: request.filter },
            request.fields,
          ),
        );
      }
      case "remove": {
        const request = body as RequestBodies["remove"];
        const result = await index.remove("ids" in request ? request.ids : request);
        // Accepted, and not complete until the index's copy in a bucket has it.
        return c.json(result, result.job ? 202 : 200);
      }
    }

    return answerRead(c, op, [collection], body);
  });
  app.all("/mcp", (c) => c.var.tenant.mcp?.(c.req.raw) ?? c.notFound());
  app.notFound(() => fail("not_found", "No such route.", 404));
  app.onError((thrown, c) => {
    const cut =
      tenant.ending.signal.aborted &&
      !(thrown instanceof GroveIndexError && thrown.code !== "deadline_exceeded");
    const e = cut
      ? new GroveIndexError("unavailable", "The server stopped before the request was done.", {
          hint: "Send it again.",
          cause: thrown,
        })
      : (repairing || restored) &&
          thrown instanceof GroveIndexError &&
          thrown.code === "store_corrupt"
        ? restarts()
        : thrown;
    if (e instanceof GroveIndexError) {
      const wait = (e.details as { retryAfterMs?: unknown } | undefined)?.retryAfterMs;
      return c.json(
        errorBody(e),
        statusFor(e.code) as ContentfulStatusCode,
        typeof wait === "number" ? { "Retry-After": String(Math.ceil(wait / 1000)) } : {},
      );
    }
    const op = operation();
    if (op) op.failure = failureOf(e);
    return c.json(
      errorBody(new GroveIndexError("internal", "The server failed to handle the request.")),
      500,
    );
  });

  const answer = async (request: Request) => app.fetch(request);
  const warm = () =>
    operate(new Usage(), async () => {
      let ready = true;
      for (const index of tenant.indexes.values()) {
        await index.warm();
        if (!(await index.ready?.())) ready = false;
      }
      tenant.begin();
      // Beside the first searches: only a save needs it.
      const opened = serverScope(() =>
        [...tenant.indexes.values()].map((index) =>
          index instanceof LocalIndex
            ? openForTexts(index.passageModel).catch(() => {})
            : undefined,
        ),
      );
      if (ready) void Promise.all(opened).then(loadMedia);
    });
  let closing: Promise<void> | undefined;
  /** Requests over the socket whose response has not yet been written out. */
  let sending = 0;
  const drain = async () => {
    stopping = true;
    const answered = new Promise<void>((resolve) => {
      idle = resolve;
      if (inProgress === 0 && sending === 0) resolve();
    });
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      Promise.all([answered, tenant.rest()]),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, stopTimeoutMs);
      }),
    ]);
    clearTimeout(timer);
  };
  if (o.listen === false) {
    log(serverStarted());
    return {
      url: "http://localhost",
      fetch: answer,
      warm,
      takeOver: () => tenant.takeOver(),
      close: () => (closing ??= drain().then(() => tenant.close())),
    };
  }
  let server: Server;
  try {
    if (o.shared) await warm();
    server = createAdaptorServer({ fetch: app.fetch }) as Server;
    if (o.socket !== undefined) await listenSocket(server, o.socket);
    else {
      server.listen(o.port ?? 0, o.host ?? "127.0.0.1");
      await once(server, "listening");
    }
  } catch (error) {
    await tenant.close();
    throw error;
  }
  server.on("request", (_request, response) => {
    sending++;
    response.once("close", () => {
      if (--sending === 0 && inProgress === 0) idle?.();
    });
  });
  if (o.shared) {
    const shared = o.shared;
    let connections = 0;
    let generation = 0;
    let armed = false;
    const check = async () => {
      if (!armed || connections || stopping) return;
      // A newer connection can submit another job while this check awaits the old one.
      const seen = generation;
      if (inProgress || sending)
        await new Promise<void>((resolve) => {
          idle = resolve;
        });
      await tenant.untilIdle();
      if (seen === generation && !connections && !inProgress && !sending && !stopping)
        shared.stop();
    };
    server.on("connection", (socket) => {
      generation++;
      connections++;
      socket.once("close", () => {
        connections--;
        void check();
      });
    });
    void shared.armed.then(() => {
      armed = true;
      return check();
    });
  }
  const address = server.address();
  let url = "http://localhost";
  if (address && typeof address !== "string") {
    const host = address.address;
    url = `http://${host.includes(":") ? `[${host}]` : host}:${address.port}`;
  }
  log({ ...serverStarted(), socket: o.socket });
  return {
    url,
    fetch: answer,
    warm,
    takeOver: () => tenant.takeOver(),
    close: () =>
      (closing ??= (async () => {
        const closed = new Promise<void>((resolve, reject) => {
          server.close((err) => (err === undefined ? resolve() : reject(err)));
        });
        closed.catch(() => {});
        server.closeIdleConnections();
        await drain();
        tenant.stop();
        server.closeAllConnections();
        await closed.finally(() => tenant.close());
      })()),
  };
}
