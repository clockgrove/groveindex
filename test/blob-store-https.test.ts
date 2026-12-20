import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { describe, it } from "node:test";
import { StoreError, StoreRegistry } from "../src/blob-store.ts";
import { httpsAdapter } from "../src/blob-store-https.ts";

const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");
const bytes = new TextEncoder().encode("hello blob");
const hash = sha(bytes);

interface Seen {
  method: string;
  url: string;
  headers: Headers;
  redirect?: string;
}

function setup(files: Map<string, Uint8Array | number>, fail?: Error) {
  const seen: Seen[] = [];
  const stub = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    seen.push({
      method: init?.method ?? "GET",
      url,
      headers: new Headers(init?.headers),
      redirect: init?.redirect,
    });
    if (fail) throw fail;
    const entry = files.get(new URL(url).pathname);
    if (entry === undefined) return new Response(null, { status: 404 });
    if (typeof entry === "number") return new Response(null, { status: entry });
    return new Response(init?.method === "HEAD" ? null : entry, { status: 200 });
  }) as typeof fetch;
  const registry = new StoreRegistry({ builtIns: false, fetch: stub }).registerAdapter(
    httpsAdapter,
  );
  return { seen, registry };
}

const URI = "https://media.example.test/base/";
const path = `/base/sha256/${hash}`;

const rejects = (p: Promise<unknown>, kind: string) =>
  assert.rejects(p, (e) => e instanceof StoreError && e.kind === kind);

describe("https blob store adapter", () => {
  it("gets <base>/sha256/<hex> with no credential", async () => {
    const { seen, registry } = setup(new Map([[path, bytes]]));
    const store = await registry.open(URI);
    assert.deepEqual(await store.get(hash), bytes);
    assert.equal(seen[0]?.method, "GET");
    assert.equal(seen[0]?.url, `https://media.example.test/base/sha256/${hash}`);
    assert.equal(seen[0]?.redirect, "follow");
    assert.equal(seen[0]?.headers.has("authorization"), false);
    assert.equal(seen[0]?.headers.has("cookie"), false);
  });

  it("has uses HEAD", async () => {
    const { seen, registry } = setup(new Map([[path, bytes]]));
    const store = await registry.open(URI);
    assert.equal(await store.has(hash), true);
    assert.equal(seen[0]?.method, "HEAD");
    assert.equal(await store.has(sha(new Uint8Array([1]))), false);
  });

  it("rejects wrong bytes as hash_mismatch", async () => {
    const { registry } = setup(new Map([[path, new Uint8Array([9, 9])]]));
    await rejects((await registry.open(URI)).get(hash), "hash_mismatch");
  });

  it("maps statuses", async () => {
    for (const [status, kind] of [
      [404, "not_found"],
      [410, "not_found"],
      [401, "unauthenticated"],
      [403, "forbidden"],
      [500, "unavailable"],
    ] as const) {
      const { registry } = setup(new Map([[path, status]]));
      await rejects((await registry.open(URI)).get(hash), kind);
    }
    const { registry } = setup(new Map([[path, 403]]));
    await rejects((await registry.open(URI)).has(hash), "forbidden");
  });

  it("reports a thrown fetch error as unavailable", async () => {
    const { registry } = setup(new Map(), new TypeError("fetch failed"));
    const store = await registry.open(URI);
    await rejects(store.get(hash), "unavailable");
    await rejects(store.has(hash), "unavailable");
  });

  it("is read only", async () => {
    const { registry } = setup(new Map());
    const store = await registry.open(URI);
    await rejects(store.put(bytes), "unsupported");
    assert.equal(store.list, undefined);
    assert.equal(store.remove, undefined);
    assert.equal(store.share, undefined);
  });

  it("describes itself without a network call", async () => {
    const { seen, registry } = setup(new Map());
    const d = await (await registry.open(URI)).describe();
    assert.equal(d.identity, "anonymous");
    assert.equal(d.auth, "none");
    assert.deepEqual(d.operations.get, { state: "allowed", learnedBy: "adapter" });
    assert.deepEqual(d.operations.has, { state: "allowed", learnedBy: "adapter" });
    assert.equal(d.operations.put.state, "unsupported");
    assert.equal(seen.length, 0);
  });

  it("refuses userinfo, query and fragment", async () => {
    const { registry } = setup(new Map());
    for (const uri of [
      "https://user:pw@media.example.test/base/",
      "https://media.example.test/base/?token=1",
      "https://media.example.test/base/#frag",
    ]) {
      await rejects(registry.open(uri), "invalid_input");
    }
  });
});
