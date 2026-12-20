// Hand-run: fetches each price row's source page and checks the price appears in its text.
// Usage: node scripts/check-prices.ts   (not run by tests; needs network)
import { PRICES } from "../src/hosted/prices.ts";

const pages = new Map<string, Promise<string>>();
const page = (url: string) => {
  let p = pages.get(url);
  if (!p) {
    p = fetch(url, { headers: { "user-agent": "groveindex-check-prices" } })
      .then((r) => (r.ok ? r.text() : Promise.reject(new Error(`HTTP ${r.status}`))))
      .then((t) => t.replace(/<[^>]*>/g, " ").replace(/&nbsp;/g, " "));
    pages.set(url, p);
  }
  return p;
};

// Pages quote prices per 1M tokens, per 1K tokens or per 1B pixels; accept each spelling of the same price.
function spellings(usd: number, unit: string): string[] {
  const out = new Set<string>([String(usd), usd.toFixed(2), usd.toFixed(3)]);
  if (unit === "1M tokens") {
    out.add(String(usd / 1000)).add((usd / 1000).toFixed(5));
    out.add((usd / 1e6).toFixed(12).replace(/0+$/, ""));
  } else out.add(usd.toFixed(12).replace(/0+$/, ""));
  if (unit === "1M pixels") out.add(String(usd * 1000)).add((usd * 1000).toFixed(2));
  return [...out];
}

let bad = 0;
for (const row of PRICES) {
  const label = `${row.route}/${row.vendor}/${row.model} ${row.input}`;
  if (row.usd === "unknown") {
    console.log(`skip     ${label}: price is unknown`);
    continue;
  }
  try {
    const text = await page(row.source);
    const found = spellings(row.usd, row.unit).some((s) => text.includes(s));
    if (!found) bad++;
    console.log(
      `${found ? "ok      " : "MISMATCH"} ${label}: $${row.usd} per ${row.unit} at ${row.source}`,
    );
  } catch (e) {
    bad++;
    console.log(`ERROR    ${label}: ${(e as Error).message} (${row.source})`);
  }
}
process.exitCode = bad > 0 ? 1 : 0;
