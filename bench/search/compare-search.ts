// Compare reports from the same inputs. Keep the raw reports as job artifacts.
import { documentFloor, subsetFloor } from "./quality-floor.ts";
import { readFileSync } from "node:fs";
import type { BenchEntry, BenchReport } from "../bench.ts";
import type { Report } from "../documents/metrics.ts";
import type { MediaReport } from "../media/bench.ts";

const [, , suite, before, after] = process.argv;
if (!before || !after) throw new Error("Expected suite, baseline and candidate files");
const rows = (path: string) => readFileSync(path, "utf8").trim();
const failures: string[] = [];
console.log(`### ${suite} search\n\n| Measure | Before | After |\n| --- | ---: | ---: |`);
function compare(name: string, a: number, b: number, floor = a) {
  console.log(`| ${name} | ${a} | ${b} |`);
  if (!Number.isFinite(a) || !Number.isFinite(b) || !Number.isFinite(floor) || b < floor)
    failures.push(name);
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
  const metrics = new Map<string, { value: number; floor: number; count?: number }>();
  if (suite === "media") {
    const { lines }: MediaReport = JSON.parse(input);
    for (const line of lines) metrics.set(line.id, { value: line.value, floor: line.value });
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
            metrics.set([mode, group, name, key].join(" / "), {
              value: scores[key],
              count: scores.count,
              floor: documentFloor(scores[key], key, group === "all" ? undefined : scores.count),
            });
        }
      }
    }
  } else if (suite === "pictures") {
    for (const line of input.split("\n")) {
      const row: BenchEntry & Partial<BenchReport> = JSON.parse(line);
      if (row.unit === "")
        metrics.set(row.bar, {
          value: row.measured,
          count: row.n,
          floor: row.bar === "look-pixel16" ? subsetFloor(row.measured, row.n, true) : row.measured,
        });
      for (const { kind, look, words } of row.perKind ?? []) {
        for (const key of ["recall10", "mrr"] as const) {
          for (const [mode, scores] of Object.entries({ look, words }))
            metrics.set([kind, mode, key].join(" / "), {
              value: scores[key],
              count: scores.n,
              floor: subsetFloor(scores[key], scores.n, true),
            });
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
  const a = rows(before);
  const b = rows(after);
  // The picture runner rejects an unprepared manifest on stderr before writing any JSON.
  if (suite === "pictures" && (!a || !b)) {
    const missing = [!a && "baseline", !b && "candidate"].filter(Boolean).join(" and ");
    console.log(`\nPictures not run (${missing}). Check that the manifest has prepared labels.`);
    process.exit(1);
  }
  const baseline = quality(a);
  const candidate = quality(b);
  for (const [key, { value, floor, count }] of baseline) {
    const other = candidate.get(key);
    if (other && count !== other.count) failures.push(key + " question count changed");
    compare(key, value, other?.value ?? NaN, floor);
  }
}
if (failures.length) throw new Error("Search regressions: " + failures.join(", "));
