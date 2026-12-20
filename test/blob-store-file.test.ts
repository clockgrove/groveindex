import assert from "node:assert/strict";
import { sha256Hex as sha } from "../src/source.ts";
import { chmod, mkdir, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { pathToFileURL } from "node:url";
import { fileAdapter } from "../src/blob-store-file.ts";
import { type BlobStore, StoreError, StoreRegistry } from "../src/blob-store.ts";
import { cleanup, tempDir } from "./helpers/fixture.ts";

const dirs: string[] = [];
after(() => cleanup(...dirs));

const enc = (text: string) => new TextEncoder().encode(text);

async function open(dir: string): Promise<BlobStore> {
  return new StoreRegistry({ builtIns: false })
    .registerAdapter(fileAdapter)
    .open(pathToFileURL(dir).href);
}

async function fresh(): Promise<string> {
  const dir = await tempDir("blob-file-");
  dirs.push(dir);
  return dir;
}

const kindOf = (kind: string) => (e: unknown) => e instanceof StoreError && e.kind === kind;

describe("file blob store", () => {
  it("round-trips put, get, has, list and remove", async () => {
    const store = await open(await fresh());
    const a = enc("alpha");
    const b = enc("beta");
    const ha = await store.put(a);
    const hb = await store.put(b);
    assert.equal(ha, sha(a));
    assert.deepEqual(await store.get(ha), a);
    assert.equal(await store.has(hb), true);
    const listed: string[] = [];
    for await (const h of store.list?.() ?? []) listed.push(h);
    assert.deepEqual(listed, [ha, hb].sort());
    assert.equal(await store.remove?.(ha), true);
    assert.equal(await store.remove?.(ha), false);
    assert.equal(await store.has(ha), false);
  });

  it("put is idempotent", async () => {
    const store = await open(await fresh());
    const h1 = await store.put(enc("same"));
    const h2 = await store.put(enc("same"));
    assert.equal(h1, h2);
    const listed: string[] = [];
    for await (const h of store.list?.() ?? []) listed.push(h);
    assert.deepEqual(listed, [h1]);
  });

  it("creates the store root on first put and lists nothing before", async () => {
    const parent = await fresh();
    const root = join(parent, "not", "yet");
    const store = await open(root);
    const before: string[] = [];
    for await (const h of store.list?.() ?? []) before.push(h);
    assert.deepEqual(before, []);
    await store.put(enc("x"));
    assert.equal((await stat(join(root, "sha256"))).isDirectory(), true);
  });

  it("get of an absent blob is not_found", async () => {
    const store = await open(await fresh());
    await assert.rejects(store.get(sha(enc("nope"))), kindOf("not_found"));
  });

  it("get of tampered bytes is hash_mismatch", async () => {
    const dir = await fresh();
    const hash = sha(enc("real"));
    await mkdir(join(dir, "sha256"), { recursive: true });
    await writeFile(join(dir, "sha256", hash), enc("fake"));
    const store = await open(dir);
    await assert.rejects(store.get(hash), kindOf("hash_mismatch"));
  });

  it("describes a local store", async () => {
    const store = await open(await fresh());
    const d = await store.describe();
    assert.equal(d.scheme, "file");
    assert.equal(d.auth, "local");
    assert.ok(d.identity.length > 0);
    assert.equal(d.operations.share.state, "unsupported");
    assert.deepEqual(d.operations.put, { state: "allowed", learnedBy: "probe" });
    assert.deepEqual(d.operations.get, { state: "allowed", learnedBy: "probe" });
  });

  const canTestPermissions = process.platform !== "win32" && process.getuid?.() !== 0;

  it("maps a refused read to forbidden and reports denied writes", {
    skip: !canTestPermissions,
  }, async () => {
    const dir = await fresh();
    const store = await open(dir);
    const hash = await store.put(enc("secret"));
    const file = join(dir, "sha256", hash);
    await chmod(file, 0o000);
    try {
      await assert.rejects(store.get(hash), kindOf("forbidden"));
    } finally {
      await chmod(file, 0o600);
    }
    await chmod(dir, 0o500);
    await chmod(join(dir, "sha256"), 0o500);
    try {
      const d = await store.describe();
      assert.equal(d.operations.put.state, "denied");
      assert.equal(d.operations.get.state, "allowed");
      await assert.rejects(store.put(enc("more")), kindOf("forbidden"));
    } finally {
      await chmod(dir, 0o700);
      await chmod(join(dir, "sha256"), 0o700);
    }
  });

  it("probes the sha256 folder, not only the root", { skip: !canTestPermissions }, async () => {
    const dir = await fresh();
    const store = await open(dir);
    await mkdir(join(dir, "sha256"));
    await chmod(join(dir, "sha256"), 0o500);
    try {
      const d = await store.describe();
      assert.deepEqual(d.operations.put, { state: "denied", learnedBy: "probe" });
      assert.equal(d.operations.remove.state, "denied");
      await assert.rejects(store.put(enc("more")), kindOf("forbidden"));
    } finally {
      await chmod(join(dir, "sha256"), 0o700);
    }
  });

  it("a root that is a regular file: describe denies, put is unavailable", async () => {
    const dir = await fresh();
    const root = join(dir, "plain-file");
    await writeFile(root, "not a folder");
    const store = await open(root);
    const d = await store.describe();
    assert.equal(d.operations.put.state, "denied");
    assert.equal(d.operations.get.state, "denied");
    await assert.rejects(store.put(enc("more")), kindOf("unavailable"));
  });

  it("refuses a file URI that names no local folder as invalid_input", {
    skip: process.platform === "win32",
  }, async () => {
    const registry = new StoreRegistry({ builtIns: false }).registerAdapter(fileAdapter);
    await assert.rejects(registry.open("file://server/share/x"), kindOf("invalid_input"));
  });
});
