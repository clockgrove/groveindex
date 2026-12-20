import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import {
  type StoreAdapter,
  type StoreBackend,
  StoreError,
  StoreRegistry,
  STORE_ERROR_KINDS,
} from "../src/blob-store.ts";
import { fileAdapter } from "../src/blob-store-file.ts";
import { httpsAdapter } from "../src/blob-store-https.ts";
import { runStoreSuite, type StoreSuiteReport, withStoreFaults } from "../src/blob-store-suite.ts";
import { cleanup, tempDir } from "./helpers/fixture.ts";

const describeReport = (report: StoreSuiteReport) =>
  report.checks.map((c) => `${c.name}: ${c.status}${c.error ? ` (${c.error})` : ""}`).join("\n");

const statusOf = (report: StoreSuiteReport, name: string) =>
  report.checks.find((c) => c.name === name)?.status;

test("the store suite passes the file adapter", async () => {
  const dir = await tempDir("suite-file");
  try {
    const report = await runStoreSuite({
      adapter: fileAdapter,
      uri: pathToFileURL(dir).href,
      place: async (hash, bytes) => {
        await mkdir(join(dir, "sha256"), { recursive: true });
        await writeFile(join(dir, "sha256", hash), bytes);
      },
    });
    assert.equal(report.passed, true, describeReport(report));
    assert.equal(statusOf(report, "wrong bytes"), "passed");
    assert.equal(statusOf(report, "list"), "passed");
    assert.equal(statusOf(report, "remove"), "passed");
  } finally {
    await cleanup(dir);
  }
});

test("the store suite passes the https adapter against a stubbed server", async () => {
  const blobs = new Map<string, Uint8Array>();
  const stub: typeof fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const hash = url.pathname.split("/").pop() ?? "";
    const bytes = blobs.get(hash);
    if (!bytes) return new Response("missing", { status: 404 });
    const method = init?.method ?? "GET";
    return new Response(method === "HEAD" ? null : bytes, { status: 200 });
  };
  const report = await runStoreSuite({
    adapter: httpsAdapter,
    uri: "https://blobs.example/store",
    fetch: stub,
    place: async (hash, bytes) => {
      blobs.set(hash, bytes);
    },
  });
  assert.equal(report.passed, true, describeReport(report));
  assert.equal(statusOf(report, "put unsupported"), "passed");
  assert.equal(statusOf(report, "wrong bytes"), "passed");
  assert.equal(statusOf(report, "list"), "skipped");
});

test("the https suite skips the checks that need seeding when nothing can place bytes", async () => {
  const stub: typeof fetch = async () => new Response("missing", { status: 404 });
  const report = await runStoreSuite({
    adapter: httpsAdapter,
    uri: "https://blobs.example/",
    fetch: stub,
  });
  assert.equal(statusOf(report, "wrong bytes"), "skipped");
  assert.equal(statusOf(report, "round trip"), "skipped");
  assert.equal(statusOf(report, "absent"), "passed");
});

/** A file-backed adapter with one deliberate defect applied to its backend. */
function broken(patch: (backend: StoreBackend) => StoreBackend): StoreAdapter {
  return {
    scheme: fileAdapter.scheme,
    async open(uri, context) {
      return patch(await fileAdapter.open(uri, context));
    },
  };
}

async function suiteOn(adapter: StoreAdapter) {
  const dir = await tempDir("suite-broken");
  try {
    return await runStoreSuite({ adapter, uri: pathToFileURL(dir).href });
  } finally {
    await cleanup(dir);
  }
}

test("a store whose has is always true fails the absent check", async () => {
  const report = await suiteOn(broken((b) => ({ ...b, has: async () => true })));
  assert.equal(report.passed, false);
  assert.equal(statusOf(report, "absent"), "failed");
});

test("a store that throws a plain Error for an absent blob fails the absent check", async () => {
  const report = await suiteOn(
    broken((b) => ({
      ...b,
      get: async (hash) => {
        try {
          return await b.get(hash);
        } catch {
          throw new Error("boom");
        }
      },
    })),
  );
  assert.equal(report.passed, false);
  assert.equal(statusOf(report, "absent"), "failed");
});

test("a store that returns other bytes on get fails the round trip", async () => {
  const report = await suiteOn(broken((b) => ({ ...b, get: async () => new Uint8Array([1]) })));
  assert.equal(report.passed, false);
  assert.equal(statusOf(report, "round trip"), "failed");
});

test("withStoreFaults surfaces every kind as that StoreError through the registry", async () => {
  const dir = await tempDir("suite-faults");
  try {
    const hash = "a".repeat(64);
    for (const kind of STORE_ERROR_KINDS) {
      for (const operation of [
        "open",
        "describe",
        "get",
        "has",
        "put",
        "list",
        "remove",
      ] as const) {
        const adapter = withStoreFaults(fileAdapter, (call) =>
          call.operation === operation ? kind : undefined,
        );
        const registry = new StoreRegistry({ builtIns: false }).registerAdapter(adapter);
        const run = async () => {
          const store = await registry.open(pathToFileURL(dir).href);
          if (operation === "describe") await store.describe();
          if (operation === "get") await store.get(hash);
          if (operation === "has") await store.has(hash);
          if (operation === "put") await store.put(new Uint8Array([1]));
          if (operation === "list") for await (const _ of store.list?.() ?? []) void _;
          if (operation === "remove") await store.remove?.(hash);
        };
        await assert.rejects(run, (error) => {
          assert.ok(error instanceof StoreError);
          assert.equal(error.kind, kind, `${kind} on ${operation}`);
          return true;
        });
      }
    }
  } finally {
    await cleanup(dir);
  }
});

test("withStoreFaults reports the injected call and leaves missing methods absent", async () => {
  const dir = await tempDir("suite-faults-shape");
  try {
    const seen: string[] = [];
    const adapter = withStoreFaults(httpsAdapter, (call) => {
      seen.push(call.operation);
      return call.operation === "has" ? "forbidden" : undefined;
    });
    const registry = new StoreRegistry({ builtIns: false, fetch: async () => new Response("") });
    const store = await registry.registerAdapter(adapter).open("https://x.example/");
    assert.equal(store.list, undefined);
    assert.equal(store.remove, undefined);
    await assert.rejects(store.has("b".repeat(64)), (error) => {
      assert.ok(error instanceof StoreError);
      assert.deepEqual(error.details, { injected: true, operation: "has" });
      assert.equal(error.message, "Injected forbidden fault on has");
      return true;
    });
    assert.deepEqual(seen, ["open", "has"]);
  } finally {
    await cleanup(dir);
  }
});

test("withStoreFaults turns hash_mismatch on get into altered bytes, empty ones too", async () => {
  const dir = await tempDir("suite-faults-bytes");
  try {
    const adapter = withStoreFaults(fileAdapter, (call) =>
      call.operation === "get" ? "hash_mismatch" : undefined,
    );
    const store = await new StoreRegistry({ builtIns: false })
      .registerAdapter(adapter)
      .open(pathToFileURL(dir).href);
    for (const bytes of [new Uint8Array([1, 2, 3]), new Uint8Array()]) {
      const hash = await new StoreRegistry({ builtIns: false })
        .registerAdapter(fileAdapter)
        .open(pathToFileURL(dir).href)
        .then((plain) => plain.put(bytes));
      await assert.rejects(store.get(hash), (error) => {
        assert.ok(error instanceof StoreError);
        assert.equal(error.kind, "hash_mismatch");
        return true;
      });
    }
  } finally {
    await cleanup(dir);
  }
});
