import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { test } from "node:test";
import { GroveIndexError } from "../../src/errors.ts";
import { PEERS, loadPeer } from "../../src/hosted/peer.ts";

const pkg = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8"));

test("the peers are the package's optional peers, with caret ranges starting at the tested versions", () => {
  assert.deepEqual(Object.keys(PEERS).sort(), Object.keys(pkg.peerDependencies).sort());
  for (const [name, version] of Object.entries(PEERS)) {
    assert.equal(pkg.peerDependencies[name], `^${version}`);
    assert.deepEqual(pkg.peerDependenciesMeta[name], { optional: true });
    assert.equal(pkg.devDependencies[name], version);
    assert.equal(pkg.dependencies[name], undefined);
    assert.match(version, /^\d+\.\d+\.\d+$/);
  }
});

test("a peer that is not installed is refused with its package, version and install command", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gidx-peer-"));
  const importer = (specifier: string) => {
    const file = join(dir, "import.mjs");
    writeFileSync(file, `export default await import(${JSON.stringify(specifier)});`);
    return import(pathToFileURL(file).href);
  };
  await assert.rejects(loadPeer("voyage-ai-provider", importer), (err) => {
    assert.ok(err instanceof GroveIndexError);
    assert.equal(err.code, "dependency_missing");
    assert.equal(err.message, "voyage-ai-provider@5.0.0 is not installed");
    assert.equal(err.hint, "npm install voyage-ai-provider@5.0.0");
    assert.deepEqual(err.details, {
      package: "voyage-ai-provider",
      version: PEERS["voyage-ai-provider"],
      install: "npm install voyage-ai-provider@5.0.0",
    });
    return true;
  });
});

test("a different package missing inside a peer is not reported as the peer missing", async () => {
  const inner = "groveindex-absent-inner-for-test";
  const importer = async () => {
    await import(inner);
  };
  await assert.rejects(loadPeer("voyage-ai-provider", importer), (err) => {
    assert.ok(!(err instanceof GroveIndexError));
    return true;
  });
});

test("an installed peer loads", async () => {
  const mod = await loadPeer<{ createVoyage: unknown }>("voyage-ai-provider");
  assert.equal(typeof mod.createVoyage, "function");
});

test("an unrelated error is rethrown unchanged", async () => {
  const boom = new Error("boom");
  await assert.rejects(
    loadPeer("ai", async () => {
      throw boom;
    }),
    (err) => err === boom,
  );
});
