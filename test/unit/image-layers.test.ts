import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { BASELINE_PINS } from "../../src/baseline.ts";
import { BGE_MANIFEST } from "../../src/model-manifest.ts";
import { speechManifests, speechModelIds } from "../../src/speech.ts";

const dockerfile = readFileSync(
  new URL("../../deploy/image/Dockerfile", import.meta.url),
  "utf8",
).replaceAll("\r\n", "\n");

function stage(parent: string, name: string) {
  const body = dockerfile.split(`FROM ${parent} AS ${name}\n`)[1];
  assert.ok(body, `missing ${name} stage from ${parent}`);
  return body.split("\nFROM ")[0]!.replace(/^#.*$/gm, "").trim();
}

test("the image removes setup locks before moving visible model folders", () => {
  const split = stage("build", "queries").split("/split-models\n")[1];
  assert.ok(split);
  assert.match(split, /^rm -rf \/models\/\.downloads\nfor dir in \/models\/\*; do$/m);
});

test("both images copy one normalized, server-owned layer per installed folder", () => {
  const queries = stage("build", "queries");
  assert.match(queries, /bge-manifest\.json/);
  assert.ok(
    queries.includes(`for dir in /models/*; do
  root="/layers/\${dir##*/}/models"
  mkdir -p "$root"
  mv "$dir" "$root/"
done
rmdir /models
find /layers -exec touch -h -d @0 {} +`),
  );
  const server = stage("base", "server");
  assert.match(server, /groupadd --gid 10001 groveindex/);
  assert.match(server, /useradd --uid 10001 --gid 10001 --create-home groveindex/);
  assert.match(server, /^USER groveindex$/m);
  assert.match(server, /GROVEINDEX_MODELS=\/models/);

  const shared = [BGE_MANIFEST.id, "browsers"];
  const local = [
    ...Object.values(BASELINE_PINS.models).flat(),
    ...speechModelIds.flatMap(speechManifests),
  ];
  for (const [target, source, folders] of [
    ["slim", "tools", shared],
    ["full", "models", [...shared, ...local.map(({ id }) => id)]],
  ] as const) {
    const setup = stage("queries", source);
    assert.ok(setup.endsWith("&& sh /split-models"));
    if (target === "slim") assert.match(setup, /gidx setup --no-local-models --models \/models/);
    else {
      assert.match(setup, /gidx setup --models \/models/);
      assert.match(setup, /for \(const model of speechModelIds\) await installSpeechModel/);
    }
    assert.deepEqual(
      stage("server", target)
        .split("\n")
        .filter((line) => line.startsWith("COPY ")),
      [...new Set(folders)]
        .sort()
        .map((folder) => `COPY --link --from=${source} --chown=10001:10001 /layers/${folder}/ /`),
    );
  }
});
