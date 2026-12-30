import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { GroveIndexClient } from "../../src/client.ts";
import { openIndex } from "../../src/index.ts";

const root = join(import.meta.dirname, "../..");
const project = mkdtempSync(join(tmpdir(), "open-index-types-"));
const tsc = join(root, "node_modules/typescript/bin/tsc");

after(() => rmSync(project, { recursive: true, force: true }));

before(() => {
  const { name, type, publishConfig } = JSON.parse(
    readFileSync(join(root, "package.json"), "utf8"),
  );
  writeFileSync(
    join(project, "package.json"),
    JSON.stringify({ name, type, exports: publishConfig.exports }),
  );
  symlinkSync(join(root, "node_modules"), join(project, "node_modules"), "junction");
  execFileSync(
    process.execPath,
    [tsc, "-p", "tsconfig.build.json", "--emitDeclarationOnly", "--outDir", join(project, "dist")],
    { cwd: root, stdio: "inherit" },
  );
});

function compile(source: string) {
  writeFileSync(join(project, "caller.ts"), source);
  execFileSync(
    process.execPath,
    [
      tsc,
      "--ignoreConfig",
      "--strict",
      "--noEmit",
      "--skipLibCheck",
      "--module",
      "nodenext",
      "caller.ts",
    ],
    { cwd: project, stdio: "inherit" },
  );
}

const folder = `const index = await openIndex({
  backend: "local", dir: ".index", embedder: new ScriptedEmbedder(), fields: {}
});`;
const server = `const remote = await openIndex({ backend: "server", url: "http://localhost", key: "key" });`;

test("folder removal accepts the documented calls", () => {
  compile(`
    import { openIndex, ScriptedEmbedder, type RemovalStatus } from "@clockgrove/groveindex";
    ${folder}
    const status: RemovalStatus = await index.finishRemoval();
    await index.finishRemoval({ now: true });
    // @ts-expect-error now must be a boolean
    await index.finishRemoval({ now: 1 });
  `);
});

test("server methods match the client", async () => {
  const remote = await openIndex({ backend: "server", url: "http://localhost", key: "key" });
  assert.ok(remote instanceof GroveIndexClient);
  assert.equal(typeof remote.findCollections, "function");
  for (const name of ["finishRemoval", "close", "localPaths", "ready", "format", "hasMedia"])
    assert.equal(name in remote, false);
  assert.equal(typeof remote.reindex, "function");
  assert.equal(typeof remote.controlReindex, "function");
  compile(`
    import { openIndex } from "@clockgrove/groveindex";
    ${server}
    await remote.reindex?.();
    await remote.controlReindex?.("start");
    // @ts-expect-error a server has no local readiness probe
    await remote.ready();
    // @ts-expect-error a server has no local format probe
    await remote.format();
    // @ts-expect-error a server has no local media probe
    await remote.hasMedia({ sha256: "a".repeat(64) });
    // @ts-expect-error only a local index finishes removal
    await remote.finishRemoval();
    // @ts-expect-error no local paths on a client
    await remote.localPaths([]);
    // @ts-expect-error no local store to close
    await remote.close();
  `);
});

test("guides cover shared and backend-specific calls", () => {
  compile(`
    import { GroveIndexClient } from "@clockgrove/groveindex/client";
    import { openIndex, ScriptedEmbedder, type SyncRequest } from "@clockgrove/groveindex";
    ${folder}
    ${server}
    declare const request: SyncRequest;
    const id = "note";
    const documents = [{ id, markdown: "A red lantern." }];
    for (const opened of [index, remote]) {
      await opened.find({ words: "lantern" });
      await opened.get({ id });
      await opened.list({ limit: 1000, offset: 0 });
      await opened.put(documents);
      await opened.patch(id, { state: "private" });
      await opened.remove([id]);
      await opened.outliers({ ids: [id] });
      await opened.status({ checkDrift: true });
      await opened.collections();
      await opened.describe();
      await opened.warm({ deadlineMs: 30000 });
      await opened.sync(request);
      await opened.pending(request);
      await opened.heldViews({ views: [] });
      await opened.heldDocuments({ ids: [id] });
      const { job } = await opened.submit({ documents });
      await opened.job(job);
      await opened.controlJob(job, "pause");
      await opened.exampleVector({ id });
    }
    await remote.reindex?.();
    await remote.controlReindex?.("switch");
    if (remote instanceof GroveIndexClient) {
      await remote.findCollections(["photos", "notes"], { words: "lantern" });
      await remote.reindex();
      await remote.controlReindex("start");
    }
    const sha256 = "a".repeat(64);
    await index.hasMedia?.({ sha256, deadlineMs: 5 });
    await index.format?.({ deadlineMs: 5 });
    await index.ready?.({ deadlineMs: 5 });
    await index.localPaths([id]);
    await index.close();
  `);
});

test("compatibility with existing Index and LocalIndex objects", () => {
  compile(`
    import { openIndex, type Index, type LocalIndex, type OpenIndexOptions } from "@clockgrove/groveindex";
    declare const options: OpenIndexOptions;
    declare const folderOptions: Extract<OpenIndexOptions, { backend: "local" }>;
    declare function wrap(index: Index): Index;
    declare function showButton(): void;
    let inferred = await openIndex({ backend: "server", url: "http://localhost", key: "key" });
    if (inferred.controlReindex) showButton();
    inferred = wrap(inferred);
    inferred = await openIndex(folderOptions);
    const common: Index = await openIndex(options);
    // Carry forward the existing private symbol alongside the 1.0.0 required methods.
    declare const methods: Pick<Index, Extract<keyof Index, symbol> |
      "warm" | "describe" | "collections" | "sync" | "pending" | "heldViews" |
      "heldDocuments" | "get" | "list" | "find" | "exampleVector" | "outliers" |
      "status" | "put" | "submit" | "job" | "controlJob" | "patch" | "remove">;
    const custom: Index = { ...methods, find: query => common.find(query) };
    const local: LocalIndex = { ...custom, close() {}, async localPaths() { return {}; } };
    // @ts-expect-error options may point to a server
    await (await openIndex(options)).finishRemoval();
  `);
});
