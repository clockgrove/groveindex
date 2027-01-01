import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const [accepted] = JSON.parse(
  readFileSync(join(import.meta.dirname, "../../deploy/image/accepted-findings.json"), "utf8"),
);
const script = join(import.meta.dirname, "../../scripts/image-findings.ts");

test("an image fails on a high or critical vulnerability that is fixed or not accepted", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "groveindex-findings-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const match = (
    name: string,
    severity: string,
    versions: string[],
    id = "new",
    type = "binary",
    path = `/bin/${name}`,
  ) => ({
    vulnerability: {
      id,
      severity,
      fix: { state: versions.length ? "fixed" : "not-fixed", versions },
    },
    artifact: { name, version: "1.0", type, locations: [{ path }] },
  });
  const run = async (matches: ReturnType<typeof match>[], ...flags: string[]) => {
    const report = join(dir, "report.json");
    await writeFile(report, JSON.stringify({ matches }));
    const { status, stdout } = spawnSync(process.execPath, [script, ...flags, report], {
      encoding: "utf8",
    });
    return { status, stdout };
  };
  const check = (...matches: ReturnType<typeof match>[]) => run(matches);
  const passing = [
    match(accepted.package, "High", [], accepted.id),
    match("minor", "Medium", ["1.1"]),
  ];
  assert.deepEqual(await check(...passing), { status: 0, stdout: "" });
  const refused = [
    match("unfixed", "Critical", []),
    match(accepted.package, "High", ["1.1"], accepted.id),
  ];
  assert.deepEqual(await check(...refused), {
    status: 1,
    stdout: `- \`${accepted.package}\` 1.0 in \`/bin/${accepted.package}\`, fixed in 1.1\n- \`unfixed\` 1.0 in \`/bin/unfixed\`, no fixed version\n`,
  });
  const failing = [match("tool", "High", ["1.10"]), match("tool", "Critical", ["1.9"])];
  assert.deepEqual(await check(...passing, ...failing), {
    status: 1,
    stdout: "- `tool` 1.0 in `/bin/tool`, fixed in 1.9, 1.10\n",
  });

  // An image built again says whether a release is enough, and if not, what has to change.
  const release = await run(passing, "--rebuilt");
  assert.equal(release.status, 0);
  assert.match(release.stdout, /^\*\*A patch release is all it takes\.\*\*/);
  const npm = (name: string, path = name) =>
    match(name, "High", ["2"], "new", "npm", `/opt/groveindex/node_modules/${path}/package.json`);
  const { status, stdout } = await run(
    [
      match("ffmpeg", "High", ["2"]),
      match("node", "High", ["2"]),
      match("stdlib", "High", ["2"], "new", "go-module"),
      npm("hono"),
      npm("@lancedb/lancedb", "@clockgrove/groveindex/node_modules/@lancedb/lancedb"),
      npm("@lancedb/lancedb-linux-x64-gnu"),
      npm("brought-along"),
      match("unfixed", "High", []),
    ],
    "--rebuilt",
  );
  assert.equal(status, 0);
  assert.match(stdout, /^\*\*A release alone does not fix this\.\*\*/);
  for (const line of [
    /`ffmpeg` .*fixed in 2\. Raise `FFMPEG_VERSION`/,
    /`node` .*fixed in 2\. Raise `NODE_VERSION`/,
    /`stdlib` .*fixed in 2\. Ubuntu has no package/,
    /`hono` .*fixed in 2\. Raise `hono` in `package.json`/,
    /`@lancedb\/lancedb` .*Raise `@lancedb\/lancedb` in `package.json`/,
    /`@lancedb\/lancedb-linux-x64-gnu` .*Raise `@lancedb\/lancedb-linux-x64-gnu` in `package.json`/,
    /`brought-along` .*Raise the package in `package.json` that brings `brought-along`/,
    /`unfixed` .*no fixed version\. Wait for one/,
  ])
    assert.match(stdout, line);
});
