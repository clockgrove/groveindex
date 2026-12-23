import type { IngestItem, IngestLedger } from "./ingest-ledger.ts";
import type { CachedVector, SourceRow, Store } from "./store.ts";

/**
 * Answers calls made while an earlier read runs with one read after it. A read answers only calls
 * made before it began, so each caller sees at least what was stored when it asked.
 */
export function merging<K, R>(read: (calls: K[]) => Promise<R[]>): (call: K) => Promise<R> {
  type Waiting = { call: K; resolve: (answer: R) => void; reject: (error: unknown) => void };
  let waiting: Waiting[] = [];
  let running = false;
  const run = async () => {
    running = true;
    while (waiting.length) {
      const asked = waiting;
      waiting = [];
      try {
        const answers = await read(asked.map(({ call }) => call));
        asked.forEach(({ resolve }, i) => resolve(answers[i] as R));
      } catch (error) {
        for (const { reject } of asked) reject(error);
      }
    }
    running = false;
  };
  return (call) => {
    const { promise, resolve, reject } = Promise.withResolvers<R>();
    waiting.push({ call, resolve, reject });
    if (!running) void run();
    return promise;
  };
}

type Key = { sha256: string; view: string };
const keyOf = ({ sha256, view }: Key) => `${sha256}\0${view}`;

/**
 * The reads that converting one document makes, merged with those of the documents beside it. For the
 * steps of the queue alone: a merged read runs under the deadline of whoever asked first.
 */
export function mergedReads<S extends Store>(store: S, ledger: IngestLedger, tree: string) {
  const vectors = new Map<string, (keys: Key[]) => Promise<CachedVector[]>>();
  const vectorsOf = (embedder: string) => {
    const known = vectors.get(embedder);
    if (known) return known;
    const read = merging<Key[], CachedVector[]>(async (calls) => {
      const keys = new Map(calls.flat().map((key) => [keyOf(key), key]));
      const found = new Map(
        (await store.cachedVectors(embedder, [...keys.values()])).map((v) => [keyOf(v), v]),
      );
      return calls.map((asked) => asked.flatMap((key) => found.get(keyOf(key)) ?? []));
    });
    vectors.set(embedder, read);
    return read;
  };
  const embedders = merging<undefined, Awaited<ReturnType<Store["embedders"]>>>(async (calls) => {
    const recorded = await store.embedders();
    return calls.map(() => recorded);
  });
  const reads: Pick<Store, "cachedVectors" | "embedders"> = {
    cachedVectors: async (embedder, keys) => (keys.length ? vectorsOf(embedder)(keys) : []),
    embedders: () => embedders(undefined),
  };
  return {
    store: new Proxy(store, {
      get(target, name) {
        if (Object.hasOwn(reads, name)) return reads[name as keyof typeof reads];
        const value = Reflect.get(target, name, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    }),
    sourceOf: merging<string, SourceRow | undefined>(async (paths) => {
      const held = new Map(
        (await store.sourcesByPaths!(tree, [...new Set(paths)])).map((row) => [row.path, row]),
      );
      return paths.map((path) => held.get(path));
    }),
    removedBefore: merging<IngestItem, boolean>((items) => ledger.removedBefore(items)),
  };
}
