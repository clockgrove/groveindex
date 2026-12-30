/**
 * The GroveIndex client: the index contract over HTTP. It runs wherever `fetch` does, so nothing it
 * loads may import a `node:` module; `test/integration/client.test.ts` checks that.
 */
import type { ReadOptions } from "./deadline.ts";
import type { FieldValue, FilterTerm } from "./store.ts";
import type { CollectionInfo } from "./collections.ts";
import type { Snapshots } from "./contract/backup.ts";
import type { IndexDescription } from "./contract/description.ts";
import type {
  DocumentSelector,
  GetRequest,
  HeldDocumentsRequest,
  HeldDocumentsResult,
  ListRequest,
  ListResult,
  PatchResult,
  PutDocument,
  PutOptions,
  PutResult,
  StoredDocument,
} from "./contract/documents.ts";
import type {
  Example,
  FindQuery,
  FindResult,
  OutliersRequest,
  OutliersResult,
} from "./contract/find.ts";
import { heldByKind, mediaKinds } from "./held-views.ts";
import type { Index } from "./contract/index-interface.ts";
import type {
  IngestJobAction,
  IngestJobStatus,
  IngestRequest,
  Queued,
  SourceReference,
} from "./contract/jobs.ts";
import type { ReindexAction, ReindexPlan, ReindexStatus } from "./contract/reindex.ts";
import type { RemoveResult, RemoveSelector } from "./contract/removal.ts";
import type { IndexStatus, StatusOptions } from "./contract/status.ts";
import type {
  HeldViewsRequest,
  HeldViewsResult,
  PendingResult,
  SyncContent,
  SyncDocument,
  SyncRequest,
  SyncResult,
  SyncView,
} from "./contract/sync.ts";
import type { Embedder } from "./embedder.ts";
import { GroveIndexError } from "./errors.ts";
import { missingExample } from "./example-diagnostics.ts";
import { checkAllAlone } from "./remove-selector.ts";
import {
  documentInput,
  fromBase64,
  HELD_IDS,
  toBase64,
  inputsOf,
  modalityOf,
  sourceDocument,
  viewInput,
} from "./portable.ts";
import {
  COLLECTIONS_PATH,
  REINDEX_PATH,
  reindexPath,
  SNAPSHOTS_PATH,
  FIND_PATH,
  jobPath,
  type Operation,
  operationPath,
  partPath,
} from "./routes.ts";
import { failureOf, isDocumentFailure, sendInParts, withBase64 } from "./client-parts.ts";
import { compatible, packageVersion, VERSION_HEADER } from "./version.ts";
import { withEmbedWords } from "./word-preference.ts";
import { OWN } from "./own.ts";

export type {
  BackupStatus,
  Restored,
  Snapshot,
  SnapshotRef,
  Snapshots,
  SomeDocuments,
} from "./contract/backup.ts";
export type { CollectionInfo } from "./collections.ts";
export type * from "./contract/baseline.ts";
export type * from "./contract/conversion.ts";
export type * from "./contract/description.ts";
export type * from "./contract/documents.ts";
export type * from "./contract/find.ts";
export type * from "./contract/index-interface.ts";
export type * from "./contract/jobs.ts";
export type * from "./contract/reindex.ts";
export type * from "./contract/removal.ts";
export type * from "./contract/status.ts";
export type * from "./contract/sync.ts";
export type { ReadOptions } from "./deadline.ts";
export type { Embedder, EmbedderInput } from "./embedder.ts";
export { GroveIndexError, type GroveIndexErrorCode } from "./errors.ts";
export type * from "./find-across.ts";
export type { SignalName } from "./find.ts";
export { fromBase64, toBase64, waitForJob } from "./portable.ts";
export type { RemovalStatus } from "./removal.ts";
export type { FieldValue, FilterOp, FilterTerm, Provenance, Scalar } from "./store.ts";
export type * from "./sync-source.ts";
export { type TokenOptions, mintToken } from "./token.ts";

function selection(selector: RemoveSelector) {
  return typeof selector === "string" || Array.isArray(selector)
    ? { ids: [selector].flat() }
    : selector;
}

function sendable(documents: ClientDocument | PutDocument | (ClientDocument | PutDocument)[]) {
  const all = [documents].flat();
  for (const doc of all) {
    if ("file" in doc && doc.file !== undefined)
      throw new GroveIndexError("invalid_input", `Document "${doc.id}" names a local file.`, {
        hint: "Send its bytes. In Node, readPutFile reads the file.",
        details: { id: doc.id },
      });
  }
  return all;
}

export interface GroveIndexClientOptions {
  /** The server's base URL. */
  url?: string;
  /** Node only. Supply instead of url and fetch. */
  socketPath?: string;
  /** An API key or a signed token. */
  key: string;
  /** The served collection; "default" when absent. */
  collection?: string;
  /** Used for every request in place of the global `fetch`, such as a Workers service binding's. */
  fetch?: typeof fetch;
  /** How often a request that is safe to repeat is tried again; 3 when absent. */
  retries?: number;
  /** When given, this caller embeds and sends vectors, never media; otherwise the server embeds. */
  embedder?: Embedder;
  /** Further spaces after `embedder`; with `embedder`, the caller's spaces must equal the server's. */
  spaces?: Embedder[];
  /** false: a find whose query leaves `embedQuery` out asks the server to embed none of it; true when absent. */
  embedWords?: boolean;
}

/** A document to put: with its content, or by `url` or `sha256` for the server to read. */
export type ClientDocument = Omit<PutDocument, "file"> | SourceReference;

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const expired = () => new GroveIndexError("deadline_exceeded", "The read deadline expired.");
const LONGEST_TIMER = 2_147_483_647;
const FIRST_RETRY_MS = 100;
/** How long a `sync` the copy has not confirmed is sent again: with the last wait, 10 minutes. */
const RESEND_MS = 9 * 60_000;
/** Codes that say a read may work if sent again. */
const TRANSIENT: ReadonlySet<string> = new Set([
  "store_locked",
  "rate_limited",
  "quota_exceeded",
  "unavailable",
]);
const GATEWAY_FAILURES: ReadonlySet<unknown> = new Set([502, 503, 504]);

/** A failure to reach the server, or a gateway's answer in its place. */
class Unreached extends GroveIndexError {}

function retryable(error: unknown, read: boolean): error is GroveIndexError {
  if (!(error instanceof GroveIndexError)) return false;
  // The writer refused before it committed anything, so a write is safe to send again.
  if (error.code === "store_locked") return true;
  return read && (error instanceof Unreached || TRANSIENT.has(error.code));
}

function retryDelay(error: GroveIndexError, attempt: number): number {
  const { retryAfterMs } = error.details;
  const backoff = FIRST_RETRY_MS * 2 ** attempt * (0.5 + Math.random() / 2);
  return typeof retryAfterMs === "number" ? Math.max(retryAfterMs, backoff) : backoff;
}

/** Waits, or stops waiting when the signal aborts, and leaves no timer behind. */
function pause(ms: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener("abort", done, { once: true });
  });
}

/** Runs a read that ends, whatever it is doing, at its deadline or when its signal aborts. */
async function bounded<T>(
  { deadlineMs, signal: given }: ReadOptions,
  work: (signal: AbortSignal | undefined, left: () => number | undefined) => Promise<T>,
): Promise<T> {
  if (deadlineMs !== undefined && (!Number.isSafeInteger(deadlineMs) || deadlineMs < 0))
    throw new GroveIndexError("invalid_input", "deadlineMs must be a nonnegative integer.");
  if (given?.aborted || deadlineMs === 0) throw expired();
  if (given === undefined && deadlineMs === undefined) return work(undefined, () => undefined);
  const end = performance.now() + (deadlineMs ?? 0);
  const controller = new AbortController();
  const stop = () => controller.abort(expired());
  const timer =
    deadlineMs === undefined ? undefined : setTimeout(stop, Math.min(deadlineMs, LONGEST_TIMER));
  given?.addEventListener("abort", stop, { once: true });
  const { signal } = controller;
  try {
    return await Promise.race([
      work(signal, () =>
        deadlineMs === undefined ? undefined : Math.max(0, Math.ceil(end - performance.now())),
      ),
      new Promise<never>((_, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      }),
    ]);
  } finally {
    clearTimeout(timer);
    given?.removeEventListener("abort", stop);
  }
}

type ClientResponse = Pick<Response, "status" | "ok" | "text"> & {
  headers: Pick<Headers, "get">;
};
type ClientFetch = (
  url: string,
  init: {
    method: string;
    headers: Record<string, string>;
    body?: string | Uint8Array<ArrayBuffer>;
    signal?: AbortSignal;
  },
) => Promise<ClientResponse>;

/** @internal Keep Node dependencies out of web bundles and load the dispatcher only on the first request. */
export function socketTransport(socketPath: string, disconnected?: () => void) {
  const moduleName = "undici";
  async function connect() {
    const { Agent, fetch }: typeof import("undici") = await import(moduleName);
    const dispatcher = new Agent({
      connections: 1,
      connect: { socketPath },
      // Undici requires a positive timeout. Larger native timers overflow to 1 ms.
      keepAliveTimeout: 2 ** 31 - 1,
    });
    if (disconnected) dispatcher.once("disconnect", disconnected);
    return { dispatcher, fetch };
  }
  let agent: ReturnType<typeof connect> | undefined;
  let closing: Promise<void> | undefined;
  return {
    async fetch(...[input, init]: Parameters<ClientFetch>) {
      if (closing) throw new GroveIndexError("unavailable", "The socket client is closed.");
      const { dispatcher, fetch } = await (agent ??= connect());
      return fetch(input, { ...init, dispatcher });
    },
    close() {
      return (closing ??= agent?.then(({ dispatcher }) => dispatcher.close()) ?? Promise.resolve());
    },
  };
}

export class GroveIndexClient<Options extends GroveIndexClientOptions = GroveIndexClientOptions>
  implements Index
{
  /** Socket clients own their connection. URL clients use the caller's fetch. */
  declare readonly close: Options extends { socketPath: string }
    ? () => Promise<void>
    : (() => Promise<void>) | undefined;
  get [OWN]() {
    return "index" as const;
  }
  private readonly url: string;
  private readonly key: string;
  private readonly collection: string;
  private readonly spaces: Embedder[];
  private readonly fetcher: ClientFetch;
  private readonly retries: number;
  private readonly embedWords: boolean;
  private description: Promise<IndexDescription> | undefined;

  constructor(o: Options) {
    if (!o.key) {
      throw new GroveIndexError("invalid_input", "The GroveIndex client needs a key.", {
        hint: "Pass the server's API key or a signed token as `key`.",
      });
    }
    if (o.socketPath !== undefined) {
      if (
        !o.socketPath ||
        o.socketPath.includes("\0") ||
        o.url !== undefined ||
        o.fetch !== undefined
      )
        throw new GroveIndexError("invalid_input", "Supply a socketPath without url or fetch.");
      const transport = socketTransport(o.socketPath);
      this.fetcher = transport.fetch;
      Object.defineProperty(this, "close", { value: transport.close });
    } else {
      if (o.url === undefined)
        throw new GroveIndexError("invalid_input", "Supply url or socketPath.");
      this.fetcher = o.fetch ?? globalThis.fetch;
    }
    const url = o.url ?? "http://localhost";
    let end = url.length;
    while (end > 0 && url[end - 1] === "/") end--;
    this.url = url.slice(0, end);
    this.key = o.key;
    this.collection = o.collection ?? "default";
    this.spaces = o.embedder === undefined ? [] : [o.embedder, ...(o.spaces ?? [])];
    this.retries = o.retries ?? 3;
    this.embedWords = o.embedWords !== false;
    if (!Number.isSafeInteger(this.retries) || this.retries < 0)
      throw new GroveIndexError("invalid_input", "retries must be a nonnegative integer.");
  }

  private call<T>(op: Operation, body: unknown): Promise<T> {
    return this.retried(false, undefined, () =>
      this.request<T>("POST", operationPath(this.collection, op), body),
    );
  }

  private read<T>(
    op: Operation,
    options: ReadOptions,
    path = operationPath(this.collection, op),
  ): Promise<T> {
    const { signal: _signal, deadlineMs: _deadlineMs, ...body } = options;
    return this.reading(options, async (signal, deadlineMs) =>
      this.request<T>("POST", path, { ...(await this.wireFilter(body)), deadlineMs }, signal),
    );
  }

  /**
   * A forwarding server passes its key's base-filter terms (`access: true`) here, but the wire
   * refuses `access`. Upstream, a missing value matches `!=` for a caller's term while an access
   * term must fail it, so each access `!=` gets a guard term that only a present value passes.
   */
  private async wireFilter<B extends object>(body: B): Promise<B> {
    const filter = (body as { filter?: unknown }).filter;
    if (!Array.isArray(filter) || !filter.some((t) => t?.access)) return body;
    const { fields } = await this.describeServer();
    const terms: Record<string, unknown>[] = [];
    for (const term of filter as Record<string, unknown>[]) {
      if (!term.access) {
        terms.push(term);
        continue;
      }
      const { access: _access, ...plain } = term;
      terms.push(plain);
      if (term.op !== "!=") continue;
      const type = (fields as Record<string, string>)[String(term.field)];
      if (type === "number") terms.push({ field: term.field, op: ">=", value: -Number.MAX_VALUE });
      else if (type === "string" || type === "version")
        terms.push({ field: term.field, op: ">", value: "" });
    }
    return { ...body, filter: terms };
  }

  /** A read: bounded, tried again when that may help, and telling the server the time left. */
  private reading<T>(
    options: ReadOptions,
    send: (signal: AbortSignal | undefined, deadlineMs: number | undefined) => Promise<T>,
  ): Promise<T> {
    return bounded(options, (signal, left) =>
      this.retried(true, signal, () => send(signal, left())),
    );
  }

  private async retried<T>(
    read: boolean,
    signal: AbortSignal | undefined,
    send: () => Promise<T>,
  ): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await send();
      } catch (error) {
        if (signal?.aborted) throw expired();
        if (attempt === this.retries || !retryable(error, read)) throw error;
        await pause(retryDelay(error, attempt), signal);
        if (signal?.aborted) throw expired();
      }
    }
  }

  warm(options: ReadOptions = {}): Promise<Record<string, never>> {
    return this.read("warm", options);
  }

  collections(options: ReadOptions = {}): Promise<CollectionInfo[]> {
    return this.reading(options, async (signal, deadlineMs) => {
      const path = COLLECTIONS_PATH + (deadlineMs === undefined ? "" : `?deadlineMs=${deadlineMs}`);
      return (await this.request<{ collections: CollectionInfo[] }>("GET", path, undefined, signal))
        .collections;
    });
  }

  /** The snapshots of the server's index, the newest first. */
  snapshots(options: ReadOptions = {}): Promise<Snapshots> {
    return this.reading(options, (signal) =>
      this.request<Snapshots>("GET", SNAPSHOTS_PATH, undefined, signal),
    );
  }

  /**
   * Has the server take a snapshot of its index, and answers the id once that has begun.
   * `snapshots` lists it once it is whole. It is kept `keepDays`, or as long as the server says.
   */
  async takeSnapshot(options: { keepDays?: number } = {}): Promise<string> {
    return (await this.request<{ id: string }>("POST", SNAPSHOTS_PATH, options)).id;
  }

  /**
   * Has the server set its index back to a snapshot, by its id or `latest`, and answers once that
   * has begun. What was removed since stays removed, unless `bringBack` is set. The server starts
   * again when it is made; `copy.restored` of the status then has this id and lists what is not in
   * the index. When it failed, nothing was changed and `snapshots` has the error.
   */
  async restoreSnapshot(
    id: string,
    options: { bringBack?: boolean } = {},
  ): Promise<{ id: string; snapshot: string }> {
    return this.request("POST", `${SNAPSHOTS_PATH}/${encodeURIComponent(id)}/restore`, options);
  }

  /** Deletes a snapshot. */
  async deleteSnapshot(id: string): Promise<void> {
    await this.request("DELETE", `${SNAPSHOTS_PATH}/${encodeURIComponent(id)}`);
  }

  /** @internal */
  protected readonly transportFailure: "remote_failed" | "unavailable" = "remote_failed";

  private async request<T>(
    method: "GET" | "POST" | "PUT" | "DELETE",
    path: string,
    body?: unknown,
    signal?: AbortSignal,
  ): Promise<T> {
    const url = this.url + path;
    // Called as a plain function: some runtimes refuse their `fetch` with another `this`.
    const send = this.fetcher;
    let response: ClientResponse;
    let text: string;
    try {
      response = await send(url, {
        method,
        ...(signal && { signal }),
        headers: {
          authorization: `Bearer ${this.key}`,
          [VERSION_HEADER]: packageVersion,
          ...(method === "POST" && { "content-type": "application/json" }),
          ...(method === "PUT" && { "content-type": "application/octet-stream" }),
        },
        ...(method === "POST" && { body: JSON.stringify(body) }),
        ...(method === "PUT" && { body: body as never }),
      });
      text = await response.text();
    } catch (cause) {
      throw new Unreached(
        this.transportFailure,
        `The GroveIndex server at ${url} could not be reached.`,
        { details: { url }, cause },
      );
    }
    const server = response.headers.get(VERSION_HEADER);
    if (server !== null && !compatible(packageVersion, server))
      throw new GroveIndexError(
        "version_unsupported",
        `The server runs GroveIndex ${server}, which this client (${packageVersion}) cannot speak to.`,
        {
          hint: "Use a client and a server of the same major version.",
          details: { client: packageVersion, server },
        },
      );
    const { status } = response;
    const Failed = GATEWAY_FAILURES.has(status) ? Unreached : GroveIndexError;
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch (cause) {
      throw new Failed(
        "remote_failed",
        `The GroveIndex server answered ${status} with something other than JSON.`,
        { details: { url, status }, cause },
      );
    }
    if (response.ok) return json as T;
    const error = isObject(json) ? json.error : undefined;
    if (
      isObject(error) &&
      typeof error.code === "string" &&
      error.code !== "" &&
      typeof error.message === "string"
    ) {
      throw new GroveIndexError(error.code, error.message, {
        ...(typeof error.hint === "string" && { hint: error.hint }),
        details: isObject(error.details) ? error.details : {},
      });
    }
    throw new Failed(
      "remote_failed",
      `The GroveIndex server answered ${status} without a GroveIndex error.`,
      { details: { url, status } },
    );
  }

  private describeServer(): Promise<IndexDescription> {
    this.description ??= this.call<IndexDescription>("describe", {});
    this.description.catch(() => {
      this.description = undefined;
    });
    return this.description;
  }

  async describe(options: ReadOptions = {}): Promise<IndexDescription> {
    return { ...(await this.read<IndexDescription>("describe", options)), backend: "server" };
  }

  async status(options: StatusOptions = {}): Promise<IndexStatus> {
    return { ...(await this.read<IndexStatus>("status", options)), backend: "server" };
  }

  /**
   * Indexes documents. A large put, or one with a document given by `url`, answers with only a
   * `job` to wait for (status 202); otherwise it answers what it wrote.
   */
  async put(
    documents: ClientDocument | ClientDocument[],
    options: PutOptions = {},
  ): Promise<PutResult> {
    const { client, transcriber } = options;
    return this.call("put", {
      documents: sendable(documents),
      ...(client && { client }),
      ...(transcriber !== undefined && { transcriber }),
    });
  }

  async submit(request: IngestRequest): Promise<IngestJobStatus> {
    const documents = sendable(request.documents);
    const { job } = await this.call<Queued>("put", { ...request, documents, job: true });
    return this.job(job);
  }

  job(id: string, options: ReadOptions = {}): Promise<IngestJobStatus> {
    return this.reading(options, (signal) =>
      this.request("GET", jobPath(this.collection, id), undefined, signal),
    );
  }

  controlJob(id: string, action: IngestJobAction): Promise<IngestJobStatus> {
    return this.retried(false, undefined, () =>
      this.request("POST", jobPath(this.collection, id, action), {}),
    );
  }

  reindex(options: ReadOptions = {}): Promise<ReindexPlan> {
    return this.reading(options, (signal, deadlineMs) => {
      const path = REINDEX_PATH + (deadlineMs === undefined ? "" : `?deadlineMs=${deadlineMs}`);
      return this.request("GET", path, undefined, signal);
    });
  }

  controlReindex(action: ReindexAction): Promise<ReindexStatus> {
    return this.retried(false, undefined, () => this.request("POST", reindexPath(action), {}));
  }

  patch(selector: DocumentSelector, fields: Record<string, FieldValue>): Promise<PatchResult> {
    return this.call("patch", { ...selection(selector), fields });
  }

  async remove(selector: RemoveSelector): Promise<RemoveResult> {
    checkAllAlone(selector);
    return this.call("remove", selection(selector));
  }

  pending(request: SyncRequest & ReadOptions): Promise<PendingResult> {
    return this.read("pending", request);
  }

  heldViews(request: HeldViewsRequest): Promise<HeldViewsResult> {
    return this.read("held-views", request);
  }

  /** Asks for more ids than a server takes at once in several requests, within one deadline. */
  heldDocuments(request: HeldDocumentsRequest): Promise<HeldDocumentsResult> {
    if (!(request?.ids?.length > HELD_IDS)) return this.read("held-documents", request);
    const ids = [...new Set(request.ids)];
    return bounded(request, async (signal, left) => {
      const found: HeldDocumentsResult = { ids: [], queued: [] };
      for (let i = 0; i < ids.length; i += HELD_IDS) {
        const deadlineMs = left();
        const some = await this.read<HeldDocumentsResult>("held-documents", {
          ...request,
          ids: ids.slice(i, i + HELD_IDS),
          ...(signal && { signal }),
          ...(deadlineMs !== undefined && { deadlineMs }),
        } as HeldDocumentsRequest);
        found.ids = found.ids.concat(some.ids);
        found.queued = found.queued.concat(some.queued);
      }
      return found;
    });
  }

  get(request: GetRequest): Promise<StoredDocument | null> {
    return this.read("get", request.text === true ? { ...request, text: {} } : request);
  }

  list(request: ListRequest = {}): Promise<ListResult> {
    return this.read("list", request);
  }

  find(query: FindQuery): Promise<FindResult> {
    return this.found(withEmbedWords(query, this.embedWords));
  }

  /** One query over several of the server's collections, ranked together. */
  findCollections(collections: string[], query: FindQuery): Promise<FindResult> {
    return this.found({ ...withEmbedWords(query, this.embedWords), collections }, FIND_PATH);
  }

  /**
   * Upstream restricts an example's lookup by access terms, but only once they carry `access`,
   * which the wire no longer accepts. So the lookup is made here, with only the access terms.
   * Only a lookup of stored documents depends on them: media that upstream embeds afresh is not
   * looked up, so it is not checked, and the check itself never embeds.
   */
  private async checkExamples(query: FindQuery, budget: ReadOptions): Promise<void> {
    const access = query.filter?.filter((term) => term.access);
    if (!access?.length || query.like === undefined) return;
    const { spaces } = await this.describeServer();
    for (const example of [query.like].flat()) {
      if ("vector" in example) continue;
      let looked = spaces;
      if ("image" in example || "audio" in example) {
        if (query.embedQuery === true) continue;
        const kind = "image" in example ? "image" : "audio";
        const taking = spaces.filter((space) => space.inputs.includes(kind));
        // A space that embeds for free embeds the media whatever the filter.
        if (taking.some((space) => !space.paid)) continue;
        looked = taking;
      }
      let found = false;
      for (const space of looked) {
        const vector = await this.exampleVector(example, space.id, { ...budget, filter: access });
        if (vector !== null) found = true;
      }
      if (!found) throw await missingExample(example, looked);
    }
  }

  private async found(
    query: FindQuery & { collections?: string[]; skipWordEmbedding?: string[] },
    path?: string,
  ): Promise<FindResult> {
    // The example check and the find share one budget.
    const result = await bounded(query, async (signal, left) => {
      const budget = (): ReadOptions => {
        const deadlineMs = left();
        return { ...(signal && { signal }), ...(deadlineMs !== undefined && { deadlineMs }) };
      };
      await this.checkExamples(query, budget());
      return this.read<FindResult>("find", { ...query, ...budget() }, path);
    });
    return {
      ...result,
      indexes: result.indexes.map((i) => ({ ...i, backend: "server" })),
    };
  }

  /** @internal */
  findTogether(indexes: Index[], query: FindQuery): Promise<FindResult> | undefined {
    const skipWordEmbedding: string[] = [];
    const collections: string[] = [];
    for (const index of indexes) {
      if (
        !(index instanceof GroveIndexClient) ||
        index.url !== this.url ||
        index.key !== this.key ||
        index.fetcher !== this.fetcher
      )
        return undefined;
      collections.push(index.collection);
      if (withEmbedWords(query, index.embedWords).embedQuery === false)
        skipWordEmbedding.push(index.collection);
    }
    // The server takes each collection once.
    if (new Set(collections).size !== collections.length) return undefined;
    // Keep example lookup and the shared word vector on the server, even with mixed defaults.
    if (
      skipWordEmbedding.length &&
      skipWordEmbedding.length < collections.length &&
      query.words?.trim() &&
      query.mode !== "keyword"
    )
      return this.found({ ...query, collections, skipWordEmbedding }, FIND_PATH);
    return this.findCollections(collections, query);
  }

  async exampleVector(
    example: Example,
    space?: string,
    options?: ReadOptions & { embedQuery?: boolean; filter?: FilterTerm[] },
  ): Promise<number[] | null> {
    const body = { ...options, example, space };
    return (await this.read<{ vector: number[] | null }>("example-vector", body)).vector;
  }

  outliers(request: OutliersRequest): Promise<OutliersResult> {
    return this.read("outliers", request);
  }

  /** @internal `sync` takes a view's `read`: its bytes go to the server in parts, a part at a time. */
  readonly readsViews = true;

  async sync(request: SyncRequest): Promise<SyncResult> {
    if (!request.documents.some((d) => d.content !== undefined) && this.spaces.length === 0)
      return this.synced(request);
    const partLimit = this.spaces.length > 0 ? undefined : (await this.describeServer()).partLimit;
    if (partLimit === undefined) {
      // A caller that embeds sends vectors, and a server that takes no parts takes base64.
      const { documents, unread } = await withBase64(request.documents);
      const withContent = documents.filter((d) => d.content !== undefined);
      const result = await this.synced(await this.prepared({ ...request, documents }, withContent));
      return unread.length ? { ...result, unread: [...(result.unread ?? []), ...unread] } : result;
    }
    const held = await this.held(request.documents);
    const sent = await sendInParts(request.documents, {
      limit: partLimit,
      held: (kind, sha256) => held[kind].has(sha256),
      has: (part) =>
        this.retried(true, undefined, () =>
          this.request("GET", partPath(this.collection, part)).then(
            () => true,
            (error) => {
              if (error instanceof GroveIndexError && error.code === "not_found") return false;
              throw error;
            },
          ),
        ),
      put: (part, bytes) =>
        this.retried(true, undefined, () =>
          this.request("PUT", partPath(this.collection, part), bytes),
        ),
    });
    let documents = sent.documents;
    const errors = [...sent.errors];
    for (;;) {
      try {
        const result = await this.synced({ ...request, documents });
        return {
          ...result,
          ...(sent.unread.length && { unread: [...(result.unread ?? []), ...sent.unread] }),
          ...(errors.length && { errors: [...(result.errors ?? []), ...errors] }),
        };
      } catch (error) {
        // A refusal of one document leaves the others to go on: it is listed without its content.
        const id = error instanceof GroveIndexError ? error.details.id : undefined;
        const refused = documents.find((d) => d.id === id && d.content !== undefined);
        if (!refused || !isDocumentFailure(error)) throw error;
        errors.push(failureOf(refused.id, error));
        documents = documents.map((d) => {
          if (d !== refused) return d;
          const { content: _content, ...listed } = d;
          return listed;
        });
      }
    }
  }

  /**
   * Sends one `sync`, again while the server has made it and the index's copy in the bucket has not
   * confirmed it. The server knows the call by its id, and then only waits for the copy.
   */
  private async synced(request: SyncRequest): Promise<SyncResult> {
    const until = Date.now() + RESEND_MS;
    const callId = toBase64(crypto.getRandomValues(new Uint8Array(16)));
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.call("sync", { ...request, callId });
      } catch (error) {
        if (!(error instanceof GroveIndexError) || error.details.unconfirmed !== true) throw error;
        if (!this.retries || Date.now() > until) throw error;
        await pause(retryDelay(error, Math.min(attempt, 3)), undefined);
      }
    }
  }

  private held(documents: SyncDocument[]) {
    return heldByKind(
      this,
      documents,
      (v, kind) => v[kind] !== undefined || (v.read !== undefined && modalityOf(v.kind) === kind),
    );
  }

  private async prepared(request: SyncRequest, withContent: SyncDocument[]): Promise<SyncRequest> {
    const spaces = this.spaces;
    if (spaces.length === 0) {
      const held = await this.held(withContent);
      return {
        ...request,
        documents: request.documents.map((d) =>
          d.content === undefined
            ? d
            : {
                ...d,
                content: {
                  ...d.content,
                  views: d.content.views.map((v): SyncView => {
                    const { image, audio, video, ...rest } = v;
                    const keepImage = image !== undefined && !held.image.has(v.sha256);
                    const keepAudio = audio !== undefined && !held.audio.has(v.sha256);
                    const keepVideo = video !== undefined && !held.video.has(v.sha256);
                    return {
                      ...rest,
                      ...(keepImage && { image }),
                      ...(keepAudio && { audio }),
                      ...(keepVideo && { video }),
                    };
                  }),
                },
              },
        ),
      };
    }

    const served = await this.describeServer();
    const label = (xs: { id: string; revision: string }[]) =>
      xs.map((x) => `${x.id}@${x.revision}`).sort();
    if (JSON.stringify(label(served.spaces)) !== JSON.stringify(label(spaces))) {
      throw new GroveIndexError(
        "embedder_changed",
        `The served index was built by ${label(served.spaces).join(", ")}, not ${label(spaces).join(", ")}.`,
        {
          details: {
            server: served.spaces.map(({ id, revision }) => ({ id, revision })),
            client: spaces.map(({ id, revision }) => ({ id, revision })),
          },
        },
      );
    }
    const held = await this.held(withContent);

    const media = {
      image: new Map<string, string>(),
      audio: new Map<string, string>(),
      video: new Map<string, string>(),
    };
    const texts = new Set<string>();
    for (const d of withContent) {
      texts.add(documentInput(sourceDocument(d), served.fields, d.content?.views ?? []));
      for (const v of d.content?.views ?? []) {
        for (const kind of mediaKinds) {
          const bytes = v[kind];
          if (bytes !== undefined && !held[kind].has(v.sha256)) media[kind].set(v.sha256, bytes);
        }
        const input = viewInput(v);
        if (input !== undefined) texts.add(input);
      }
    }
    const vectorsBy = new Map<string, Map<string, number[]>>();
    const put = (space: Embedder, key: string, vecs: Float32Array[], keys: string[]) => {
      const mine = vectorsBy.get(space.id) ?? new Map<string, number[]>();
      keys.forEach((k, i) => mine.set(`${key}\0${k}`, Array.from(vecs[i] ?? [])));
      vectorsBy.set(space.id, mine);
    };
    for (const space of spaces) {
      const takes = inputsOf(space);
      const imageHashes = [...media.image.keys()];
      if (takes.includes("image") && imageHashes.length > 0) {
        const bytes = imageHashes.map((h) => fromBase64(media.image.get(h) as string));
        put(
          space,
          "image",
          await (space.embedImages as NonNullable<Embedder["embedImages"]>)(bytes),
          imageHashes,
        );
      }
      const audioHashes = [...media.audio.keys()];
      if (takes.includes("audio") && audioHashes.length > 0) {
        const bytes = audioHashes.map((h) => fromBase64(media.audio.get(h) as string));
        put(
          space,
          "audio",
          await (space.embedAudio as NonNullable<Embedder["embedAudio"]>)(bytes),
          audioHashes,
        );
      }
      const videoHashes = [...media.video.keys()];
      if (takes.includes("video") && videoHashes.length > 0) {
        const bytes = videoHashes.map((h) => fromBase64(media.video.get(h) as string));
        put(
          space,
          "video",
          await (space.embedVideo as NonNullable<Embedder["embedVideo"]>)(bytes),
          videoHashes,
        );
      }
      const all = [...texts];
      if (takes.includes("text") && all.length > 0) {
        put(space, "text", await space.embedTexts(all), all);
      }
    }
    const vectorFor = (space: Embedder, key: string, k: string) =>
      vectorsBy.get(space.id)?.get(`${key}\0${k}`);

    const documents = request.documents.map((d): SyncDocument => {
      if (d.content === undefined) return d;
      const text = documentInput(sourceDocument(d), served.fields, d.content?.views ?? []);
      const textVectors: Record<string, number[]> = {};
      for (const space of spaces) {
        const vec = vectorFor(space, "text", text);
        if (vec !== undefined) textVectors[space.id] = vec;
      }
      const content: SyncContent = {
        sha256: d.content.sha256,
        views: d.content.views.map((v): SyncView => {
          const { image: _image, audio: _audio, video: _video, vectors: _sent, ...rest } = v;
          const modality = modalityOf(v.kind);
          const vectors: Record<string, number[]> = {};
          for (const space of spaces) {
            const vec =
              modality === "text"
                ? vectorFor(space, "text", viewInput(v) ?? "")
                : vectorFor(space, modality, v.sha256);
            if (vec !== undefined) vectors[space.id] = vec;
          }
          return Object.keys(vectors).length > 0 ? { ...rest, vectors } : rest;
        }),
        textVectors,
      };
      return { ...d, content };
    });
    return {
      ...request,
      documents,
      ...(withContent.length > 0 && {
        vectorsBy: spaces.map(({ id, revision }) => ({ id, revision })),
      }),
    };
  }
}
