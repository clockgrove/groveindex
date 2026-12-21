import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type BlobSource, type BlobSourceSettings, openBlobSource } from "./blob-source.ts";
import {
  checkedQuery,
  checkLike,
  type ExampleSearch,
  queryCaps,
  resolveExamples,
  type QueryCaps,
} from "./query-caps.ts";
import { findAcross, type Example, type Index } from "./contract.ts";
import { GroveIndexError } from "./errors.ts";
import { LocalIndex } from "./local.ts";
import { type StoreSpec, storeLocation, withServerHttp } from "./open-store.ts";
import { closeIndex, openSurfaceIndex, type SurfaceOptions } from "./surface.ts";

type Mcp = {
  (request: Request): Promise<Response>;
  forTenant?: (index: Index, state: string) => Mcp;
};

// Count a hash like any other UTF-8 identifier, keeping the original example for lookup.
function forByteCount(example: Example): Example {
  return "sha256" in example ? { id: example.sha256 } : example;
}

export interface TenantOptions
  extends Pick<
    SurfaceOptions,
    "collection" | "embedder" | "spaces" | "models" | "speech" | "language" | "convertWith"
  > {
  queryCaps?: Partial<QueryCaps>;
  /** Already-open collections, closed by their owner. Supply either indexes or store. */
  indexes?: Index[];
  /** The store whose selected collection the server opens and closes. */
  store?: StoreSpec;
  /** The content-addressed source byte-less views are read from: `<root>/sha256/<hex>`. */
  blobSource?: BlobSourceSettings;
  /** Serves /mcp behind the same authentication and body limit. */
  mcp?: Mcp;
  /** Build an MCP handler over the server's collection, sharing its write queue. */
  mcpForIndex?: (index: Index, state: string) => Mcp;
}

function serverStore(store: StoreSpec): StoreSpec {
  if (!("uri" in store) || !store.uri.startsWith("s3://") || store.credentialsEnv !== undefined)
    return store;
  return {
    ...store,
    credentialsEnv: {
      accessKeyId: "AWS_ACCESS_KEY_ID",
      secretAccessKey: "AWS_SECRET_ACCESS_KEY",
      ...((store.env ?? process.env).AWS_SESSION_TOKEN && { sessionToken: "AWS_SESSION_TOKEN" }),
    },
  };
}

export class Tenant {
  readonly name = "default";
  readonly indexes = new Map<string, Index>();
  readonly blobs?: BlobSource;
  mcp?: Mcp;
  private writes: Promise<unknown> = Promise.resolve();
  private owned?: Index;
  private scratch?: string;

  private reads = 0;
  private readonly caps: QueryCaps;

  private constructor(caps: QueryCaps, blobs?: BlobSource) {
    this.caps = caps;
    this.blobs = blobs;
  }

  static async open(o: TenantOptions): Promise<Tenant> {
    if ((o.indexes === undefined) === (o.store === undefined)) {
      throw new GroveIndexError("invalid_input", "Supply either indexes or a store.");
    }
    const tenant = new Tenant(
      queryCaps(o.queryCaps),
      o.blobSource && (await openBlobSource(o.blobSource)),
    );
    try {
      if (o.store !== undefined) {
        const store = withServerHttp(serverStore(o.store));
        const place = "memory" in store ? undefined : storeLocation(store);
        // The local backend needs a filesystem lock directory even when its tables live in S3.
        if (!place || place.remote) tenant.scratch = await mkdtemp(join(tmpdir(), "gidx-serve-"));
        const dir = tenant.scratch ?? place!.dir;
        tenant.owned = await openSurfaceIndex(
          {
            folder: dir,
            index: dir,
            collection: o.collection,
            embedder: o.embedder,
            spaces: o.spaces,
            models: o.models,
            speech: o.speech,
            language: o.language,
            convertWith: o.convertWith,
          },
          { store },
        );
      }
      for (const index of tenant.owned ? [tenant.owned] : o.indexes!) {
        const { collection } = await index.describe();
        if (tenant.indexes.has(collection)) {
          throw new GroveIndexError(
            "invalid_input",
            `Collection "${collection}" is served twice.`,
            {
              details: { collection },
            },
          );
        }
        const first = tenant.indexes.values().next().value;
        if (first && (!(first instanceof LocalIndex) || !first.sharesStore(index))) {
          throw new GroveIndexError("invalid_input", "All collections must share one store root.");
        }
        tenant.indexes.set(collection, index);
      }
      const factory = o.mcpForIndex ?? o.mcp?.forTenant;
      if (factory) {
        const index = tenant.indexes.values().next().value;
        if (!index || tenant.indexes.size !== 1 || (o.mcp && o.mcpForIndex)) {
          throw new GroveIndexError(
            "invalid_input",
            "Index-backed MCP needs one index and one handler.",
          );
        }
        tenant.scratch ??= await mkdtemp(join(tmpdir(), "gidx-serve-"));
        const queued = tenant.served(index);
        const handler = factory(queued, tenant.scratch);
        tenant.mcp = handler.forTenant?.(queued, tenant.scratch) ?? handler;
      } else if (o.mcp) {
        // Opaque handlers may write through an index captured by the caller.
        const handler = o.mcp;
        tenant.mcp = (request) => tenant.queued(() => handler(request));
      }
      return tenant;
    } catch (error) {
      await tenant.close();
      throw error;
    }
  }

  queued<T>(work: () => Promise<T>): Promise<T> {
    const run = this.writes.then(work);
    this.writes = run.catch(() => undefined);
    return run;
  }

  async read<T>(work: () => Promise<T>): Promise<T> {
    if (this.reads >= this.caps.maxConcurrentReads) {
      throw new GroveIndexError("quota_exceeded", "Too many concurrent reads.", {
        details: { retryAfterMs: 100 },
      });
    }
    this.reads++;
    try {
      return await work();
    } finally {
      this.reads--;
    }
  }

  served(index: Index): Index & ExampleSearch {
    return {
      describe: () => this.read(() => index.describe()),
      collections: () => this.read(() => index.collections()),
      status: (options) => this.read(() => index.status(options)),
      pending: (request) => this.read(() => index.pending(request)),
      heldViews: (request) => this.read(() => index.heldViews(request)),
      get: (request) => this.read(() => index.get(request)),
      list: (request) => this.read(() => index.list(request)),
      hasMedia: (request) => this.read(() => index.hasMedia?.(request) ?? Promise.resolve(false)),
      findWithExamples: (query, examples, resolve) =>
        this.read(async () => {
          const q = checkedQuery(this.caps, query);
          const like = await resolveExamples(this.caps, examples, resolve);
          return index.find({ ...q, like });
        }),
      find: (query) =>
        this.read(() => {
          const like = query.like;
          const { collections, ...q } = checkedQuery(this.caps, {
            ...query,
            like: like && [like].flat().map(forByteCount),
          });
          q.like = like;
          if (!collections) return index.find(q);
          if (new Set(collections).size !== collections.length)
            throw new GroveIndexError("invalid_input", "Duplicate collection.");
          const indexes = collections.map((name) => {
            const selected = this.indexes.get(name);
            if (!selected)
              throw new GroveIndexError("invalid_input", "Unknown collection.", {
                details: { collection: name },
              });
            return selected;
          });
          return findAcross(indexes, q);
        }),
      exampleVector: (...args) =>
        this.read(() => {
          checkLike(this.caps, forByteCount(args[0]));
          return index.exampleVector(...args);
        }),
      rank: (request) => this.read(() => index.rank(request)),
      sync: (request) => this.queued(() => index.sync(request)),
      put: (documents, options) => this.queued(() => index.put(documents, options)),
      remove: (ids) => this.queued(() => index.remove(ids)),
    };
  }

  async close(): Promise<void> {
    await this.writes;
    try {
      if (this.owned) await closeIndex(this.owned);
    } finally {
      if (this.scratch) await rm(this.scratch, { recursive: true, force: true });
    }
  }
}
