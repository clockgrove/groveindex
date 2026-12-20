/** The bars, read from docs/bench.md. */
import { readFile } from "node:fs/promises";

export type Op = ">=" | "<=" | "<" | "=";
export interface Bar {
  id: string;
  op: Op;
  value: number;
  unit: "" | "ms";
  where: string;
}

export const DOCS_URL = new URL("../docs/bench.md", import.meta.url);

/** The cells of each table row that carries an id. */
function idRows(markdown: string): string[][] {
  return markdown
    .split("\n")
    .map((line) => line.split("|").map((c) => c.trim()))
    .filter(
      (cells) => cells.length >= 6 && /^[a-z0-9-]+$/.test(cells[1] ?? "") && cells[1] !== "id",
    );
}

export function parseBars(markdown: string): Bar[] {
  const bars: Bar[] = [];
  for (const cells of idRows(markdown)) {
    const m = /^(>=|<=|<|=)\s*([\d.]+)\s*(%|ms)?$/.exec(cells[3] ?? "");
    if (!m) continue;
    const num = Number(m[2]);
    bars.push({
      id: cells[1] as string,
      op: m[1] as Op,
      value: m[3] === "%" ? num / 100 : num,
      unit: m[3] === "ms" ? "ms" : "",
      where: cells[4] as string,
    });
  }
  return bars;
}

/** The search bench's bars: every set bar except the media bench's `media-*` rows, which `readSlots` reads. */
export async function readBars(path: string | URL = DOCS_URL): Promise<Map<string, Bar>> {
  return new Map(
    parseBars(await readFile(path, "utf8"))
      .filter((b) => !b.id.startsWith("media-"))
      .map((b) => [b.id, b]),
  );
}

export function passes(bar: Bar, measured: number): boolean {
  switch (bar.op) {
    case ">=":
      return measured >= bar.value;
    case "<=":
      return measured <= bar.value;
    case "<":
      return measured < bar.value;
    case "=":
      return measured === bar.value;
  }
}

/** Every table row with an id: its bar, or null where the bar cell is exactly `not set`. */
export function parseSlots(markdown: string): Map<string, Bar | null> {
  const known = new Map(parseBars(markdown).map((b) => [b.id, b]));
  const slots = new Map<string, Bar | null>();
  for (const cells of idRows(markdown)) {
    const id = cells[1] as string;
    if (cells[3] === "not set") slots.set(id, null);
    else if (known.has(id)) slots.set(id, known.get(id) as Bar);
  }
  return slots;
}

export async function readSlots(path: string | URL = DOCS_URL): Promise<Map<string, Bar | null>> {
  return parseSlots(await readFile(path, "utf8"));
}
