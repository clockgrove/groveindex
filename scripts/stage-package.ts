import assert from "node:assert/strict";
import { cp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

const readManifest = async (dir: string) =>
  JSON.parse(await readFile(join(dir, "package.json"), "utf8"));
const root = await readManifest(".");
const name = "@lancedb/lancedb";
const source = join("node_modules", name);
const lance = await readManifest(source);
assert.equal(lance.version, root.dependencies[name], "Reinstall the pinned LanceDB before packing");
delete lance.optionalDependencies["@huggingface/transformers"];
delete lance.optionalDependencies.openai;

for (const [dep, version] of Object.entries(lance.dependencies)) {
  assert.equal(root.dependencies[dep], version, `Match LanceDB's dependency on ${dep}`);
}
const natives = Object.fromEntries(
  Object.entries(root.optionalDependencies).filter(([dep]) => dep.startsWith("@lancedb/")),
);
assert.deepEqual(natives, lance.optionalDependencies, "Match LanceDB's native packages");

// pnpm follows bundled dependencies recursively, including the build host's binary.
// GroveIndex installs these directly on the destination platform.
delete lance.dependencies;
delete lance.optionalDependencies;

// pnpm packs this directory after prepack. Never edit a manifest in the shared store.
const stage = root.publishConfig.directory;
delete root.publishConfig.directory;
await rm(stage, { recursive: true, force: true });
for (const file of root.files) {
  await cp(file, join(stage, file), { recursive: true });
}
const bundle = join(stage, source);
await cp(join(source, "dist"), join(bundle, "dist"), { recursive: true });
await cp("src/tokenizers/LICENSE", join(bundle, "LICENSE"));
await writeFile(join(bundle, "package.json"), JSON.stringify(lance, null, 2));
await writeFile(join(stage, "package.json"), JSON.stringify(root, null, 2));
