/** Counters and histograms, and their OpenMetrics text. */
export type Labels = Record<string, string>;

export const OPENMETRICS = "application/openmetrics-text; version=1.0.0; charset=utf-8";

const escaped = (value: string) =>
  value.replaceAll("\\", "\\\\").replaceAll('"', '\\"').replaceAll("\n", "\\n");
const labelled = (labels: Labels) => {
  const pairs = Object.entries(labels).map(([name, value]) => `${name}="${escaped(value)}"`);
  return pairs.length ? `{${pairs.join(",")}}` : "";
};

export type Sample = [suffix: string, labels: Labels, value: number];

export class Counter {
  private readonly values = new Map<string, { labels: Labels; value: number }>();

  add(labels: Labels, n = 1) {
    const key = JSON.stringify(labels);
    const held = this.values.get(key);
    if (held) held.value += n;
    else this.values.set(key, { labels, value: n });
  }

  samples(): Sample[] {
    return [...this.values.values()].map(({ labels, value }) => ["_total", labels, value]);
  }
}

/** Requests sent to the bucket of a folder's copy and of its snapshots, each try counted, by S3 operation. */
export const copyRequests = new Counter();

export class Histogram {
  private readonly bounds: number[];
  private readonly values = new Map<
    string,
    { labels: Labels; counts: number[]; sum: number; count: number }
  >();

  constructor(bounds: number[]) {
    this.bounds = bounds;
  }

  observe(labels: Labels, value: number) {
    const key = JSON.stringify(labels);
    let held = this.values.get(key);
    if (!held) {
      held = { labels, counts: this.bounds.map(() => 0), sum: 0, count: 0 };
      this.values.set(key, held);
    }
    for (const [i, bound] of this.bounds.entries()) if (value <= bound) held.counts[i]!++;
    held.sum += value;
    held.count++;
  }

  samples(extra: Labels = {}): Sample[] {
    return [...this.values.values()].flatMap(({ labels, counts, sum, count }) => {
      const all = { ...labels, ...extra };
      return [
        ...this.bounds.map(
          (bound, i): Sample => ["_bucket", { ...all, le: String(bound) }, counts[i]!],
        ),
        ["_bucket", { ...all, le: "+Inf" }, count] satisfies Sample,
        ["_count", all, count] satisfies Sample,
        ["_sum", all, sum] satisfies Sample,
      ];
    });
  }
}

export interface Family {
  name: string;
  type: "counter" | "gauge" | "histogram" | "info";
  help: string;
  samples: Sample[];
}

export function openMetrics(families: Family[]): string {
  const lines = families.flatMap(({ name, type, help, samples }) => {
    const unit = /_(seconds|bytes)$/.exec(name)?.[1];
    return [
      `# TYPE ${name} ${type}`,
      ...(unit ? [`# UNIT ${name} ${unit}`] : []),
      `# HELP ${name} ${help}`,
      ...samples.map(([suffix, labels, value]) => `${name}${suffix}${labelled(labels)} ${value}`),
    ];
  });
  return `${[...lines, "# EOF"].join("\n")}\n`;
}
