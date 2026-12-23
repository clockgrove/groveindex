import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const [accepted] = JSON.parse(
  readFileSync(join(import.meta.dirname, "../deploy/image/accepted-findings.json"), "utf8"),
);
const script = join(import.meta.dirname, "../scripts/image-findings.ts");

test("an image fails on a high or critical vulnerability that is fixed or not accepted", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "groveindex-findings-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const match = (name: string, severity: string, versions: string[], id = "new") => ({
    vulnerability: {
      id,
      severity,
      fix: { state: versions.length ? "fixed" : "not-fixed", versions },
    },
    artifact: { name, version: "1.0", locations: [{ path: `/bin/${name}` }] },
  });
  const check = async (...matches: ReturnType<typeof match>[]) => {
    const report = join(dir, "report.json");
    await writeFile(report, JSON.stringify({ matches }));
    const { status, stdout } = spawnSync(process.execPath, [script, report], { encoding: "utf8" });
    return { status, stdout };
  };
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
});
