import { GroveIndexError } from "./errors.ts";

export interface PassageModel {
  window: number;
  /** Includes the tokenizer's special tokens. */
  count: (input: string) => number;
  prefix?: string;
}

export function passageInput(model: PassageModel, context: string, text: string): string {
  return (model.prefix ?? "") + (context ? `${context}\n` : "") + text;
}

// Grow the probe before bisecting so each chunk need only tokenize its own neighbourhood.
function fittingPrefix(chars: string[], start: number, fits: (s: string) => boolean): number {
  let low = 0;
  let high = 1;
  const remaining = chars.length - start;
  while (high < remaining && fits(chars.slice(start, start + high).join(""))) {
    low = high;
    high *= 2;
  }
  high = Math.min(high, remaining);
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (fits(chars.slice(start, start + mid).join(""))) low = mid;
    else high = mid - 1;
  }
  return low;
}

export function passages(model: PassageModel, title: string, path: string[], source: string) {
  const { count, window } = model;
  const labels = [title, ...path].filter(Boolean);
  const full = labels.join(" › ");
  // Reserve room for prose while splitting. Restore the full label on each chunk that fits.
  const withinBudget = (s: string) => count(passageInput(model, s, "")) <= window / 2;
  let context = "";
  for (const label of labels.reverse()) {
    const suffix: string = context ? ` › ${context}` : "";
    if (withinBudget(label + suffix)) {
      context = label + suffix;
      continue;
    }
    const chars = Array.from(label);
    const length = fittingPrefix(chars, 0, (s) => withinBudget(s + suffix));
    if (length) context = chars.slice(0, length).join("").trimEnd() + suffix;
    break;
  }
  const fits = (s: string) => count(passageInput(model, context, s.trim())) <= window;
  const chars = Array.from(source.trim());
  const chunks: { context: string; text: string }[] = [];
  let start = 0;
  let consumed = 0;
  while (consumed < chars.length) {
    const previous = start;
    const size = fittingPrefix(chars, start, fits);
    let end = start + size;
    if (end <= consumed) {
      if (start === consumed)
        throw new GroveIndexError("invalid_input", "Text model window cannot fit a passage.");
      start = consumed;
      continue;
    }
    if (end < chars.length) {
      const candidate = chars.slice(start, end).join("");
      for (const boundary of [/\r?\n[ \t]*\r?\n/g, /[.!?。！？](?:\s+|(?<=[。！？]))/gu, /\s+/gu]) {
        const last = Array.from(candidate.matchAll(boundary)).at(-1);
        if (!last) continue;
        const cut = candidate.slice(0, last.index + last[0].length);
        const next = start + Array.from(cut).length;
        if (next > consumed && cut.trim() && fits(cut)) {
          end = next;
          break;
        }
      }
    }
    const text = chars.slice(start, end).join("").trim();
    if (text) {
      const complete = context === full || count(passageInput(model, full, text)) <= window;
      chunks.push({ context: complete ? full : context, text });
    }
    consumed = end;
    while (consumed < chars.length && /\s/u.test(chars[consumed] as string)) consumed++;
    start = consumed;
    if (consumed === chars.length || /\n\s*\n\s*$/u.test(chars.slice(previous, consumed).join("")))
      continue;

    // Overlap whole words or unspaced sentences, at most one sixteenth of the window beyond special tokens.
    const budget = count("") + Math.floor(window / 16);
    for (let i = end - 1; i > previous; i--) {
      if (!/[\s。！？]/u.test(chars[i - 1] as string) || /\s/u.test(chars[i] as string)) continue;
      if (count(chars.slice(i, end).join("")) > budget) break;
      start = i;
    }
  }
  return chunks;
}
