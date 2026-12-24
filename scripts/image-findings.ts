/**
 * Fails when an image has a high or critical vulnerability, unless it has no fixed version and
 * deploy/image/accepted-findings.json accepts it, with a reason:
 * `node scripts/image-findings.ts <report.json>...`, of Grype's JSON reports. It prints each such
 * package and the versions with the fixes, if any, as a Markdown list. For the
 * vulnerabilities themselves, run Grype on the image.
 *
 * With `--rebuilt`, the report is of an image built again from this checkout. It then prints whether
 * a release alone fixes what was found, or else what has to change first, and does not fail.
 */
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";

type Match = {
  vulnerability: { id: string; severity: string; fix: { state: string; versions: string[] } };
  artifact: {
    name: string;
    version: string;
    type: string;
    locations: { path: string }[] | null;
  };
};

const read = (path: string) =>
  JSON.parse(readFileSync(new URL(`../${path}`, import.meta.url), "utf8"));
const accepted: { id: string; package: string; reason: string }[] = read(
  "deploy/image/accepted-findings.json",
);

/** What to change so that a build takes a fixed version of the package. */
function change({ name, type, locations }: Match["artifact"]): string {
  if (type === "deb") return "Ubuntu has no package with the fix yet, so wait for it.";
  if (name === "ffmpeg") return "Raise `FFMPEG_VERSION` in `deploy/image/Dockerfile`.";
  if (name === "node" && type !== "npm")
    return "Raise `NODE_VERSION` in `deploy/image/Dockerfile`.";
  const [, from = name] =
    /\/node_modules\/((?:@[^/]+\/)?[^/]+)/.exec(locations?.[0]?.path ?? "") ?? [];
  const { dependencies, devDependencies } = read("package.json");
  return from in { ...dependencies, ...devDependencies }
    ? `Raise \`${from}\` in \`package.json\`.`
    : `Raise the package in \`package.json\` that brings \`${from}\`.`;
}

const { values, positionals } = parseArgs({
  options: { rebuilt: { type: "boolean", default: false } },
  allowPositionals: true,
});
const packages = new Map<string, { fixes: Set<string>; change: string }>();
for (const report of positionals) {
  const { matches } = JSON.parse(readFileSync(report, "utf8")) as { matches: Match[] };
  for (const { vulnerability, artifact } of matches) {
    if (!["High", "Critical"].includes(vulnerability.severity)) continue;
    const fixed = vulnerability.fix.state === "fixed";
    if (!fixed && accepted.some((a) => a.id === vulnerability.id && a.package === artifact.name)) {
      continue;
    }
    const path = artifact.locations?.[0]?.path;
    const name = `\`${artifact.name}\` ${artifact.version}${path ? ` in \`${path}\`` : ""}`;
    const found = packages.get(name) ?? { fixes: new Set(), change: change(artifact) };
    for (const version of fixed ? vulnerability.fix.versions : []) found.fixes.add(version);
    packages.set(name, found);
  }
}
if (values.rebuilt)
  console.log(
    packages.size
      ? "**A release alone does not fix this.** Built again from this repository, the image still has:\n"
      : "**A patch release is all it takes.** Built again from this repository, the image has none of these.",
  );
for (const name of [...packages.keys()].sort()) {
  const { fixes: found, change } = packages.get(name)!;
  const fixes = [...found].sort((a, b) => a.localeCompare(b, "en", { numeric: true }));
  const fix = fixes.length ? `fixed in ${fixes.join(", ")}` : "no fixed version";
  const next = fixes.length
    ? change
    : "Wait for one, or accept it in `deploy/image/accepted-findings.json`.";
  console.log(`- ${name}, ${fix}${values.rebuilt ? `. ${next}` : ""}`);
}
if (packages.size && !values.rebuilt) process.exitCode = 1;
