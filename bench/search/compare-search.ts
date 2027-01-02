// Compare reports from the same inputs. Keep the raw reports as job artifacts.
import { readFileSync } from "node:fs";
import type { BenchEntry, BenchReport } from "../bench.ts";
import type { Report } from "../documents/metrics.ts";
import type { MediaReport } from "../media/bench.ts";

const [, , suite, before, after] = process.argv;
if (!before || !after) throw new Error("Expected suite, baseline and candidate files");
const rows = (path: string) => readFileSync(path, "utf8").trim();
const failures: string[] = [];
console.log(`### ${suite} search\n\n| Measure | Before | After |\n| --- | ---: | ---: |`);
function compare(name: string, a: number, b: number) {
  console.log(`| ${name} | ${a} | ${b} |`);
  if (!Number.isFinite(a) || !Number.isFinite(b) || b < a) failures.push(name);
}

interface Query {
  id: string;
  rank: number | null;
}
interface Mixed {
  omit: string;
  notes: Query[];
  filtered: Query[];
  picture: Query;
}
function mixed(input: string) {
  const reports: Mixed[] = JSON.parse(input);
  const count = (queries: Query[]) => queries.filter((q) => q.rank !== null && q.rank <= 5).length;
  const full = reports.find((r) => r.omit === "none");
  if (!full || !full.notes.length || full.filtered.length !== full.notes.length)
    throw new Error("Missing mixed control");
  return { reports, full, count: count(full.notes), control: count(full.filtered) };
}

function quality(input: string) {
  const metrics = new Map<string, number>();
  if (suite === "media") {
    const { lines }: MediaReport = JSON.parse(input);
    for (const line of lines) metrics.set(line.id, line.value);
  } else if (suite === "documents") {
    const { byMode }: { byMode: Record<string, { quality: Report }> } = JSON.parse(input);
    for (const [mode, { quality }] of Object.entries(byMode)) {
      for (const [group, values] of Object.entries({
        all: { overall: quality.overall },
        kind: quality.byKind,
        format: quality.byFormat,
      })) {
        for (const [name, scores] of Object.entries(values)) {
          for (const key of ["recallAt10", "mrr", "anchorAccuracy"] as const)
            metrics.set([mode, group, name, key].join(" / "), scores[key]);
        }
      }
    }
  } else if (suite === "pictures") {
    for (const line of input.split("\n")) {
      const row: BenchEntry & Partial<BenchReport> = JSON.parse(line);
      if (row.unit === "") metrics.set(row.bar, row.measured);
      for (const { kind, look, words } of row.perKind ?? []) {
        for (const key of ["recall10", "mrr"] as const) {
          metrics.set(kind + " / look / " + key, look[key]);
          metrics.set(kind + " / words / " + key, words[key]);
        }
      }
    }
  }
  if (!metrics.size) throw new Error("Missing quality measures");
  return metrics;
}

if (suite === "mixed") {
  const a = mixed(rows(before));
  const b = mixed(rows(after));
  const n = a.full.notes.length;
  if (n !== b.full.notes.length) throw new Error("Different question counts");
  compare("Notes in top five out of " + n, a.count, b.count);
  compare("Filtered out of " + n, a.control, b.control);
  if (b.count < b.control - 1) failures.push("Mixed answers more than one below filtered");
  compare(
    "Picture first (1 = yes)",
    Number(a.full.picture.rank === 1),
    Number(b.full.picture.rank === 1),
  );
  if (b.full.picture.rank !== 1) failures.push("Picture missed first place");
  for (const report of a.reports) {
    const candidate = b.reports.find((r) => r.omit === report.omit);
    if (!candidate) throw new Error("Missing " + report.omit);
    const misses = (r: Mixed) =>
      r.notes
        .filter((q) => q.rank === null)
        .map((q) => q.id)
        .join(", ") || "—";
    console.log(`| Misses (omit ${report.omit}) | ${misses(report)} | ${misses(candidate)} |`);
  }
} else {
  const baseline = quality(rows(before));
  const candidate = quality(rows(after));
  for (const [key, value] of baseline) compare(key, value, candidate.get(key) ?? NaN);
}
if (failures.length) throw new Error("Search regressions: " + failures.join(", "));
