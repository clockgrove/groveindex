import { createHash } from "node:crypto";
import {
  type BlobStore,
  type CredentialSource,
  STORE_ERROR_KINDS,
  STORE_OPERATIONS,
  type StoreAdapter,
  type StoreBackend,
  StoreError,
  type StoreErrorKind,
  type StoreOperation,
  StoreRegistry,
} from "./blob-store.ts";

export interface FaultCall {
  operation: StoreOperation | "open" | "describe";
  hash?: string;
}

/** Wraps an adapter so `inject` can make any open or backend call fail with a chosen StoreError kind. */
export function withStoreFaults(
  adapter: StoreAdapter,
  inject: (call: FaultCall) => StoreErrorKind | undefined,
): StoreAdapter {
  const fault = (call: FaultCall): StoreError | undefined => {
    const kind = inject(call);
    if (kind === undefined) return undefined;
    return new StoreError(kind, `Injected ${kind} fault on ${call.operation}`, {
      details: { injected: true, operation: call.operation },
    });
  };
  const check = (call: FaultCall): void => {
    const error = fault(call);
    if (error) throw error;
  };

  return {
    scheme: adapter.scheme,
    async open(uri, context) {
      check({ operation: "open" });
      const backend = await adapter.open(uri, context);
      const wrapped: StoreBackend = {
        async describe() {
          check({ operation: "describe" });
          return backend.describe();
        },
        async get(hash) {
          const error = fault({ operation: "get", hash });
          if (error?.kind === "hash_mismatch") return corrupted(backend, hash);
          if (error) throw error;
          return backend.get(hash);
        },
        async has(hash) {
          check({ operation: "has", hash });
          return backend.has(hash);
        },
      };
      const { put, list, remove, share } = backend;
      if (put) {
        wrapped.put = async (hash, bytes) => {
          check({ operation: "put", hash });
          return put.call(backend, hash, bytes);
        };
      }
      if (list) {
        wrapped.list = async function* () {
          check({ operation: "list" });
          yield* list.call(backend);
        };
      }
      if (remove) {
        wrapped.remove = async (hash) => {
          check({ operation: "remove", hash });
          return remove.call(backend, hash);
        };
      }
      if (share) {
        wrapped.share = async (hash, options) => {
          check({ operation: "share", hash });
          return share.call(backend, hash, options);
        };
      }
      return wrapped;
    },
  };
}

async function corrupted(backend: StoreBackend, hash: string): Promise<Uint8Array> {
  let real: Uint8Array;
  try {
    real = await backend.get(hash);
  } catch {
    return new Uint8Array([0xff, 0x00]);
  }
  if (real.length === 0) return new Uint8Array([0]);
  const altered = new Uint8Array(real);
  altered[0] = (altered[0] ?? 0) ^ 0xff;
  return altered;
}

export interface StoreSuiteOptions {
  adapter: StoreAdapter;
  uri: string;
  /** Writes raw bytes under a hash, bypassing the store: needed for read-only stores and to plant wrong bytes. */
  place?: (hash: string, bytes: Uint8Array) => Promise<void>;
  credentialSources?: CredentialSource[];
  fetch?: typeof fetch;
}

export interface StoreSuiteCheck {
  name: string;
  status: "passed" | "failed" | "skipped";
  error?: string;
}

export interface StoreSuiteReport {
  passed: boolean;
  checks: StoreSuiteCheck[];
}

class Skip extends Error {}

const sha256 = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");

function dataFor(name: string, length: number): Uint8Array {
  const out = new Uint8Array(length);
  for (let offset = 0, counter = 0; offset < length; counter++) {
    const block = createHash("sha256").update(`${name}:${counter}`).digest();
    out.set(block.subarray(0, Math.min(block.length, length - offset)), offset);
    offset += block.length;
  }
  return out;
}

const same = (a: Uint8Array, b: Uint8Array): boolean =>
  a.length === b.length && a.every((value, i) => value === b[i]);

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

async function rejectsWith(kind: StoreErrorKind, what: string, run: () => Promise<unknown>) {
  try {
    await run();
  } catch (error) {
    assert(error instanceof StoreError, `${what} rejected with a non-StoreError: ${error}`);
    assert(error.kind === kind, `${what} rejected with ${error.kind}, expected ${kind}`);
    return;
  }
  throw new Error(`${what} did not reject, expected ${kind}`);
}

const AUTHS = ["none", "local", "bearer", "basic", "key"];
const STATES = ["allowed", "denied", "unsupported", "unknown"];
const LEARNED = ["adapter", "probe", "credential"];

/** Runs the conformance checks against one adapter and reports each; it needs no test framework. */
export async function runStoreSuite(options: StoreSuiteOptions): Promise<StoreSuiteReport> {
  const { adapter, uri, place } = options;

  const openWith = (target: StoreAdapter): Promise<BlobStore> => {
    const registry = new StoreRegistry({
      builtIns: false,
      ...(options.fetch ? { fetch: options.fetch } : {}),
    });
    registry.registerAdapter(target);
    for (const source of options.credentialSources ?? []) {
      registry.registerCredentialSource(source);
    }
    return registry.open(uri);
  };
  const open = () => openWith(adapter);

  const putSupported = async (store: BlobStore): Promise<boolean> =>
    (await store.describe()).operations.put.state !== "unsupported";

  /** Makes the bytes readable under their hash: through put when the store takes writes, else through place. */
  async function seed(store: BlobStore, bytes: Uint8Array): Promise<string> {
    const hash = sha256(bytes);
    if (await putSupported(store)) {
      assert((await store.put(bytes)) === hash, "put returned a hash other than the sha256 hex");
    } else if (place) {
      await place(hash, bytes);
    } else {
      throw new Skip("the store takes no put and no place was given");
    }
    return hash;
  }

  const checks: [string, () => Promise<void>][] = [
    [
      "describe",
      async () => {
        const store = await open();
        const description = await store.describe();
        assert(
          typeof description.identity === "string" && description.identity !== "",
          "identity is not a non-empty string",
        );
        assert(AUTHS.includes(description.auth), `auth ${description.auth} is not a known kind`);
        for (const op of STORE_OPERATIONS) {
          const report = description.operations[op];
          assert(report !== undefined, `operation ${op} is missing`);
          assert(STATES.includes(report.state), `${op} state ${report.state} is invalid`);
          assert(LEARNED.includes(report.learnedBy), `${op} learnedBy ${report.learnedBy} invalid`);
        }
        for (const op of ["list", "remove", "share"] as const) {
          const offered = typeof store[op] === "function";
          const state = description.operations[op].state;
          assert(offered || state === "unsupported", `${op} is absent but reported ${state}`);
          assert(!offered || state !== "unsupported", `${op} is offered but reported unsupported`);
        }
      },
    ],
    [
      "absent",
      async () => {
        const store = await open();
        const hash = sha256(dataFor("absent", 32));
        assert((await store.has(hash)) === false, "has reported an absent hash as present");
        await rejectsWith("not_found", "get of an absent hash", () => store.get(hash));
      },
    ],
    [
      "round trip",
      async () => {
        const store = await open();
        const sizes = [0, 1, 1024 * 1024];
        for (const size of sizes) {
          const bytes = dataFor(`round trip ${size}`, size);
          const hash = await seed(store, bytes);
          assert(hash === sha256(bytes), `seeded hash differs for ${size} bytes`);
          assert((await store.has(hash)) === true, `has is false after seeding ${size} bytes`);
          const read = await store.get(hash);
          assert(same(read, bytes), `get returned different bytes for ${size} bytes`);
          if (await putSupported(store)) {
            assert((await store.put(bytes)) === hash, `put is not idempotent for ${size} bytes`);
            assert(same(await store.get(hash), bytes), `bytes changed after a repeated put`);
          }
        }
      },
    ],
    [
      "invalid hash",
      async () => {
        const store = await open();
        await rejectsWith("invalid_input", "get of ABC", () => store.get("ABC"));
        await rejectsWith("invalid_input", "has of ABC", () => store.has("ABC"));
      },
    ],
    [
      "put unsupported",
      async () => {
        const store = await open();
        if (await putSupported(store)) throw new Skip("the store accepts put");
        await rejectsWith("unsupported", "put", () => store.put(dataFor("put unsupported", 8)));
      },
    ],
    [
      "wrong bytes",
      async () => {
        if (!place) throw new Skip("no place was given");
        const store = await open();
        const hash = sha256(dataFor("wrong bytes A", 16));
        await place(hash, dataFor("wrong bytes B", 16));
        await rejectsWith("hash_mismatch", "get of planted wrong bytes", () => store.get(hash));
      },
    ],
    [
      "list",
      async () => {
        const store = await open();
        if (!store.list) throw new Skip("the store offers no list");
        const hashes = [
          await seed(store, dataFor("list 1", 20)),
          await seed(store, dataFor("list 2", 21)),
        ];
        const listed: string[] = [];
        for await (const hash of store.list()) listed.push(hash);
        for (const hash of hashes) assert(listed.includes(hash), `list misses ${hash}`);
        for (const hash of listed) {
          assert(/^[0-9a-f]{64}$/.test(hash), `list yielded ${hash}, not 64 lowercase hex`);
        }
      },
    ],
    [
      "remove",
      async () => {
        const store = await open();
        if (!store.remove) throw new Skip("the store offers no remove");
        const hash = await seed(store, dataFor("remove", 24));
        assert((await store.remove(hash)) === true, "remove of a present blob was not true");
        assert((await store.has(hash)) === false, "has is true after remove");
        assert((await store.remove(hash)) === false, "second remove was not false");
      },
    ],
    [
      "every error kind",
      async () => {
        const probe = await open();
        const operations: ("open" | "describe" | "get" | "has" | "put")[] = [
          "open",
          "describe",
          "get",
          "has",
        ];
        if (await putSupported(probe)) operations.push("put");
        const hash = sha256(dataFor("every error kind", 16));
        for (const kind of STORE_ERROR_KINDS) {
          for (const operation of operations) {
            const faulty = withStoreFaults(adapter, (call) =>
              call.operation === operation ? kind : undefined,
            );
            const what = `${kind} on ${operation}`;
            await rejectsWith(kind, what, async () => {
              const store = await openWith(faulty);
              if (operation === "describe") return store.describe();
              if (operation === "get") return store.get(hash);
              if (operation === "has") return store.has(hash);
              if (operation === "put") return store.put(dataFor("every error kind put", 8));
            });
          }
        }
      },
    ],
  ];

  const results: StoreSuiteCheck[] = [];
  for (const [name, run] of checks) {
    try {
      await run();
      results.push({ name, status: "passed" });
    } catch (error) {
      if (error instanceof Skip) {
        results.push({ name, status: "skipped", error: error.message });
      } else {
        const message = error instanceof Error ? error.message : String(error);
        results.push({ name, status: "failed", error: message });
      }
    }
  }
  return { passed: results.every((check) => check.status !== "failed"), checks: results };
}
