/**
 * Fails when an image has a high or critical vulnerability that a newer version of a package fixes:
 * `node scripts/image-findings.ts <report.json>...`, of Grype's JSON reports. It prints each such
 * package and the versions with the fixes, as a Markdown list. For the vulnerabilities themselves,
 * run Grype on the image.
 */
import { readFileSync } from "node:fs";

type Match = {
  vulnerability: { severity: string; fix: { state: string; versions: string[] } };
  artifact: { name: string; version: string; locations: { path: string }[] | null };
};

const packages = new Map<string, Set<string>>();
for (const report of process.argv.slice(2)) {
  const { matches } = JSON.parse(readFileSync(report, "utf8")) as { matches: Match[] };
  for (const { vulnerability, artifact } of matches) {
    if (!["High", "Critical"].includes(vulnerability.severity)) continue;
    if (vulnerability.fix.state !== "fixed") continue;
    const path = artifact.locations?.[0]?.path;
    const name = `\`${artifact.name}\` ${artifact.version}${path ? ` in \`${path}\`` : ""}`;
    const fixes = packages.get(name) ?? new Set();
    for (const version of vulnerability.fix.versions) fixes.add(version);
    packages.set(name, fixes);
  }
}
for (const name of [...packages.keys()].sort()) {
  const fixes = [...packages.get(name)!].sort((a, b) =>
    a.localeCompare(b, "en", { numeric: true }),
  );
  console.log(`- ${name}, fixed in ${fixes.join(", ")}`);
}
if (packages.size) process.exitCode = 1;
