/**
 * Times `index.put` of an ordinary Markdown note and a small CSV file, inside a server request
 * (`serverScope`) and in process, and prints a Markdown table. Run it on a checkout, then on a copy
 * of the base commit's src/, and compare:
 *
 *   node bench/push-time.ts [runs]    (default 20; the first put of each kind is a warm-up)
 */
import { execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LocalIndex } from "../src/local.ts";
import { serverScope } from "../src/sandbox.ts";
import { ScriptedEmbedder } from "../src/scripted.ts";

const runs = Math.max(1, Number(process.argv[2] ?? 20) || 20);

const markdown = (n: number): string => {
  const paragraph = (topic: string) =>
    `The ${topic} was reviewed on the morning of the ${n}th run. Every figure was checked against the ledger, and the notes that follow record what changed, who agreed to it and what is still open. `.repeat(
      3,
    );
  return [
    `# Field notes ${n}`,
    paragraph("survey"),
    "## Harvest",
    paragraph("harvest"),
    "## Storage",
    paragraph("storage"),
    "### Open questions",
    paragraph("budget"),
  ].join("\n\n");
};

const csv = (n: number): string => {
  const rows = ["id,name,quantity,price,note"];
  for (let i = 0; i < 40; i++)
    rows.push(`${i},item ${i} of ${n},${i * 3 + 1},${i}.25,"checked, shelf ${i % 5}"`);
  return rows.join("\n");
};

type Kind = "markdown" | "csv";
const documents: Record<Kind, (id: string, n: number) => Parameters<LocalIndex["put"]>[0]> = {
  markdown: (id, n) => ({ id, markdown: markdown(n) }),
  csv: (id, n) => ({
    id,
    bytes: Buffer.from(csv(n)).toString("base64"),
    mediaType: "text/csv",
  }),
};

const median = (xs: number[], q: number): number => {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.ceil(q * s.length) - 1)] ?? Number.NaN;
};

const commit = (): string => {
  try {
    return execFileSync("git", ["rev-parse", "--short", "HEAD"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return "unknown";
  }
};

const dir = await mkdtemp(join(tmpdir(), "push-time-"));
const index = await LocalIndex.open({
  dir,
  collection: "bench",
  embedder: new ScriptedEmbedder(16),
  fields: {},
});
const rows: string[] = [];
const seen = new Set<string>();
try {
  for (const path of ["server scope", "local"] as const) {
    for (const kind of ["markdown", "csv"] as const) {
      const times: number[] = [];
      let failed = 0;
      for (let n = 0; n <= runs; n++) {
        const doc = documents[kind](`${path}-${kind}-${n}`.replace(" ", "-"), n);
        const put = () => index.put(doc);
        const start = performance.now();
        try {
          await (path === "server scope" ? serverScope(put) : put());
          if (n > 0) times.push(performance.now() - start);
        } catch (error) {
          if (n === 0) continue;
          failed++;
          const code = (error as { code?: string }).code ?? "error";
          const line = String((error as Error).message)
            .split("\n")[0]
            ?.replace(/Document "[^"]*": /, "");
          const key = `${path}/${kind}/${code}/${line}`;
          if (!seen.has(key)) {
            seen.add(key);
            console.error(`${path} ${kind}: ${code}: ${line}`);
          }
        }
      }
      const ms = (q: number) => (times.length ? median(times, q).toFixed(1) : "-");
      rows.push(`| ${path} | ${kind} | ${times.length} | ${failed} | ${ms(0.5)} | ${ms(0.9)} |`);
    }
  }
} finally {
  await index.close();
  await rm(dir, { recursive: true, force: true });
}

console.log("| path | document | runs ok | failed | median ms | p90 ms |");
console.log("| --- | --- | ---: | ---: | ---: | ---: |");
console.log(rows.join("\n"));
console.log(`\nnode ${process.version}, ${process.platform}, commit ${commit()}, ${runs} runs`);
