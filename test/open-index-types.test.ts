import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { openIndex } from "../src/index.ts";

const root = join(import.meta.dirname, "..");
const project = mkdtempSync(join(tmpdir(), "open-index-types-"));
const tsc = join(root, "node_modules/.bin/tsc");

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
    tsc,
    ["-p", "tsconfig.build.json", "--emitDeclarationOnly", "--outDir", join(project, "dist")],
    { cwd: root, stdio: "inherit" },
  );
});

function compile(source: string) {
  writeFileSync(join(project, "caller.ts"), source);
  execFileSync(
    tsc,
    [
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
  for (const name of ["finishRemoval", "close", "localPaths"]) assert.equal(name in remote, false);
  assert.equal(typeof remote.reindex, "function");
  assert.equal(typeof remote.controlReindex, "function");
  compile(`
    import { openIndex } from "@clockgrove/groveindex";
    ${server}
    await remote.reindex();
    await remote.controlReindex("start");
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
    await remote.reindex();
    await remote.controlReindex("switch");
    await index.localPaths([id]);
    await index.close();
  `);
});

test("compatibility with existing Index and LocalIndex objects", () => {
  compile(`
    import { openIndex, type Index, type LocalIndex, type OpenIndexOptions } from "@clockgrove/groveindex";
    declare const options: OpenIndexOptions;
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
