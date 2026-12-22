import type {
  Anchor as CanonicalAnchor,
  CanonicalDocument,
  Segment,
} from "@clockgrove/groveconvert";
import { passages, type PassageModel } from "./passages.ts";
import { GroveIndexError } from "./errors.ts";
import { type Anchor, type LoadedView, sha256Hex } from "./source.ts";

export const MAX_CHUNK = 2000;

const IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);
const ATX = /^ {0,3}(#{1,6})(?:[ \t](.*))?$/;
const SETEXT = /^ {0,3}(?:=+|-+)[ \t]*$/;
const FENCE = /^ {0,3}(`{3,}|~{3,})/;
/** A line that starts another block: it ends an open paragraph and begins none. */
const BLOCK_START = /^ {0,3}(?:[>*+-][ \t]|[>*+-]$|\d{1,9}[.)](?:[ \t]|$)|<|\|)/;
/** Indented code: it continues an open paragraph but begins none. */
const INDENTED = /^(?: {4}|\t)/;

/** An ATX heading's text: trimmed, without its closing run of `#`. */
const atxText = (rest: string): string => {
  const t = rest.trim();
  let j = t.length;
  while (j > 0 && t[j - 1] === "#") j--;
  if (j === 0) return "";
  if (j === t.length || t[j - 1] === " " || t[j - 1] === "\t") return t.slice(0, j).trim();
  return t;
};

export const viewAnchor = (a: CanonicalAnchor): Anchor => {
  if (a.page !== undefined) return a.bbox ? { page: a.page, bbox: a.bbox } : { page: a.page };
  if (a.section !== undefined) return { section: [a.section] };
  if (a.startS !== undefined) return { startS: a.startS, endS: a.endS };
  if (a.sheet !== undefined) return { sheet: a.sheet, range: a.range };
  if (a.slide !== undefined) return { slide: a.slide };
  return { fragment: a.fragment };
};

interface Heading {
  start: number;
  level: number;
  text: string;
}

/** ATX and setext headings outside fenced code, each at the offset of its first line. */
const headingsOf = (markdown: string): Heading[] => {
  const found: Heading[] = [];
  let fence: string | undefined;
  let offset = 0;
  /** The open paragraph a setext underline would make a heading of. */
  let paragraph: { start: number; lines: string[] } | undefined;
  for (const line of markdown.split("\n")) {
    const opening = FENCE.exec(line)?.[1];
    if (fence !== undefined) {
      if (opening && opening[0] === fence[0] && opening.length >= fence.length) fence = undefined;
    } else if (opening) {
      fence = opening;
      paragraph = undefined;
    } else if (paragraph && SETEXT.test(line)) {
      const text = paragraph.lines.map((l) => l.trim()).join(" ");
      found.push({ start: paragraph.start, level: line.trim()[0] === "=" ? 1 : 2, text });
      paragraph = undefined;
    } else {
      const atx = ATX.exec(line);
      if (atx) {
        found.push({ start: offset, level: atx[1]?.length ?? 1, text: atxText(atx[2] ?? "") });
        paragraph = undefined;
      } else if (
        line.trim() === "" ||
        BLOCK_START.test(line) ||
        (!paragraph && INDENTED.test(line))
      ) {
        paragraph = undefined;
      } else if (paragraph) {
        paragraph.lines.push(line);
      } else {
        paragraph = { start: offset, lines: [line] };
      }
    }
    offset += line.length + 1;
  }
  return found;
};

const pathAt = (headings: Heading[], offset: number): string[] => {
  const stack: Heading[] = [];
  for (const h of headings) {
    if (h.start > offset) break;
    while (stack.length > 0 && (stack[stack.length - 1]?.level ?? 0) >= h.level) stack.pop();
    stack.push(h);
  }
  return stack.map((h) => h.text);
};

const splitLong = (markdown: string, from: number, to: number): [number, number][] => {
  const parts: [number, number][] = [];
  let s = from;
  while (to - s > MAX_CHUNK) {
    const bound = s + MAX_CHUNK;
    let cut = markdown.lastIndexOf("\n\n", bound - 2) + 2;
    if (cut <= s) cut = markdown.lastIndexOf("\n", bound - 1) + 1;
    if (cut <= s) cut = bound;
    parts.push([s, cut]);
    s = cut;
  }
  parts.push([s, to]);
  return parts;
};

export function viewsOf(
  doc: CanonicalDocument,
  assetBytes: Record<string, Uint8Array> = {},
  id = "",
  model?: PassageModel,
): LoadedView[] {
  const { markdown } = doc;
  const anchorById = new Map(doc.anchors.map((a) => [a.id, a]));
  const anchorsOf = (s: Segment): CanonicalAnchor[] =>
    s.anchors.flatMap((a) => {
      const found = anchorById.get(a);
      return found ? [found] : [];
    });

  const headings = headingsOf(markdown);
  const title = doc.metadata.title?.trim() || id;
  const split = (from: number, to: number, anchor?: Anchor) => {
    const path = pathAt(headings, from);
    if (!path.length && anchor && "section" in anchor) path.push(...anchor.section);
    const text = markdown.slice(from, to).trim();
    if (model) return passages(model, title, path, text);
    const context = [title, ...path].filter(Boolean).join(" › ");
    return text ? [{ text, context }] : [];
  };
  const records: LoadedView[] = [];
  const covered: Segment[] = [];
  const others: { segment: Segment; anchor: CanonicalAnchor }[] = [];
  let times = 0;
  let cells = 0;
  for (const segment of doc.segments) {
    const anchors = anchorsOf(segment);
    const time = anchors.find((a) => a.startS !== undefined);
    const sheet = anchors.find((a) => a.sheet !== undefined);
    const record = time ?? sheet;
    if (record) {
      covered.push(segment);
      const anchor = viewAnchor(record);
      const cuts = model
        ? headings.map((h) => h.start).filter((n) => n > segment.start && n < segment.end)
        : [];
      let from = segment.start;
      for (const to of [...cuts, segment.end]) {
        for (const part of split(from, to, anchor)) {
          records.push(
            time
              ? { view: `t${times++}`, kind: "transcript", ...part, anchor }
              : { view: `r${cells++}`, kind: "text", ...part, anchor },
          );
        }
        from = to;
      }
    } else if (anchors[0]) {
      others.push({ segment, anchor: anchors[0] });
    }
  }

  const anchorAt = (offset: number, among: { segment: Segment; anchor: CanonicalAnchor }[]) => {
    let best: { segment: Segment; anchor: CanonicalAnchor } | undefined;
    for (const c of among) {
      if (
        c.segment.start <= offset &&
        offset < c.segment.end &&
        (!best || c.segment.start > best.segment.start)
      )
        best = c;
    }
    const path = pathAt(headings, offset);
    if (best) {
      // GroveConvert writes a heading path as one string.
      const whole = best.anchor.section !== undefined && best.anchor.section === path.join(" > ");
      return whole ? { section: path } : viewAnchor(best.anchor);
    }
    return path.length > 0 ? { section: path } : undefined;
  };

  const cuts = new Set<number>([0, markdown.length]);
  for (const h of headings) cuts.add(h.start);
  for (const s of [...covered, ...others.map((o) => o.segment)]) {
    cuts.add(Math.min(Math.max(s.start, 0), markdown.length));
    cuts.add(Math.min(Math.max(s.end, 0), markdown.length));
  }
  const points = [...cuts].sort((a, b) => a - b);
  const chunks: LoadedView[] = [];
  let n = 0;
  for (let i = 0; i + 1 < points.length; i++) {
    const from = points[i] as number;
    const to = points[i + 1] as number;
    if (covered.some((s) => s.start <= from && from < s.end)) continue;
    for (const [s, e] of model ? [[from, to] as const] : splitLong(markdown, from, to)) {
      const first = model ? s : e - markdown.slice(s, e).trimStart().length;
      const anchor = anchorAt(first, others);
      for (const part of split(s, e, anchor)) {
        chunks.push({ view: `m${n++}`, kind: "text", ...part, ...(anchor && { anchor }) });
      }
    }
  }

  const everySegment = doc.segments.flatMap((segment) => {
    const anchor = anchorsOf(segment)[0];
    return anchor ? [{ segment, anchor }] : [];
  });
  const images: LoadedView[] = [];
  let m = 0;
  for (const asset of doc.assets) {
    if (!IMAGE_TYPES.has(asset.mediaType)) continue;
    const image = assetBytes[asset.id];
    if (!image && !asset.sha256) {
      throw new GroveIndexError(
        "invalid_input",
        `Asset ${asset.id} has neither bytes nor a sha256.`,
        {
          details: { id, asset: asset.id },
        },
      );
    }
    if (image && asset.sha256 && sha256Hex(image) !== asset.sha256) {
      throw new GroveIndexError(
        "invalid_input",
        `Asset ${asset.id} bytes do not match its sha256.`,
        {
          details: { id, asset: asset.id },
        },
      );
    }
    const explicit = asset.anchor === undefined ? undefined : anchorById.get(asset.anchor);
    let anchor = explicit && viewAnchor(explicit);
    if (!anchor) {
      const at = markdown.indexOf(asset.name);
      if (at >= 0) anchor = anchorAt(at, everySegment);
    }
    images.push({
      view: `i${m++}`,
      kind: "image",
      ...(anchor && { anchor }),
      ...(image && { image }),
      ...(asset.sha256 && { sha256: asset.sha256 }),
    });
  }

  return [...chunks, ...records, ...images];
}
