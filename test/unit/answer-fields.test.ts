import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { ANSWERS } from "../../src/answers.ts";
import type { IndexDescription } from "../../src/contract/description.ts";
import type { IndexStatus } from "../../src/contract/status.ts";

const root = join(import.meta.dirname, "../..");
const embedder = { id: "one", revision: "1", dimension: 2, paid: false };
const common = { backend: "local", collection: "one", embedder };

it("publishes and preserves damage, rebuild instructions and per-space local queries", async () => {
  const status: IndexStatus = {
    ...common,
    recordedEmbedder: null,
    documents: 0,
    builtFrom: null,
    fresh: false,
    removal: { complete: false, rebuild: ["old"] },
    damaged: { table: "documents", hint: "Restore the copy." },
  };
  const description: IndexDescription = {
    ...common,
    spaces: [{ ...embedder, inputs: ["text"], localQueries: true }],
    media: ["text"],
    fields: {},
  };
  assert.deepEqual(ANSWERS.status.parse(status), status);
  assert.deepEqual(ANSWERS.describe.parse(description), description);

  const {
    components: { schemas },
  } = JSON.parse(await readFile(join(root, "docs/openapi.json"), "utf8"));
  const removal = schemas.StatusAnswer.properties.removal;
  assert.deepEqual(removal.properties.rebuild.items, { type: "string" });
  assert.equal(removal.properties.rebuild.type, "array");
  assert.ok(!removal.required.includes("rebuild"));
  const damage = schemas.StatusAnswer.properties.damaged;
  assert.deepEqual(damage.properties, { table: { type: "string" }, hint: { type: "string" } });
  assert.deepEqual(damage.required, ["table", "hint"]);
  assert.ok(!schemas.StatusAnswer.required.includes("damaged"));
  const space = schemas.DescribeAnswer.properties.spaces.items;
  assert.equal(space.properties.localQueries.const, true);
  assert.ok(!space.required.includes("localQueries"));
});

it("rejects contract fields omitted from the answer schemas", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "answer-fields-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await symlink(join(root, "node_modules"), join(dir, "node_modules"), "junction");
  await symlink(join(root, "src"), join(dir, "src"), "junction");
  await writeFile(join(dir, "package.json"), '{"type":"module"}');
  await writeFile(
    join(dir, "tsconfig.json"),
    JSON.stringify({
      extends: join(root, "tsconfig.json"),
      include: ["probe.ts", "src/answers.ts"],
    }),
  );
  await writeFile(
    join(dir, "probe.ts"),
    `
    import "./src/contract/status.ts";
    import "./src/contract/sync.ts";
    import "./src/contract/description.ts";
    declare module "./src/contract/status.ts" {
      interface IndexStatus { extraStatus?: string }
      interface ServerRun { extraServer?: string }
      interface SpaceDrift { extraDrift?: string }
    }
    declare module "./src/contract/sync.ts" {
      interface PendingResult { extraPending: string }
      interface SyncQueued { extraQueued?: string }
    }
    declare module "./src/contract/description.ts" {
      interface IndexDescription { extraDescription?: string }
    }
  `,
  );
  const result = spawnSync(
    process.execPath,
    [join(root, "node_modules/typescript/bin/tsc"), "--pretty", "false"],
    { cwd: dir, encoding: "utf8" },
  );
  assert.notEqual(result.status, 0, result.stderr || result.stdout);
  const diagnostics = result.stdout
    .split(/\r?\n(?=\S)/)
    .filter((message) => message.includes("answers.ts("))
    .join("\n");
  for (const field of [
    "extraStatus",
    "extraDescription",
    "extraServer",
    "extraDrift",
    "extraPending",
    "extraQueued",
  ]) {
    assert.match(diagnostics, new RegExp(`\\b${field}\\b`));
  }
});
