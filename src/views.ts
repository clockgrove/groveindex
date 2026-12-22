import { markdownToText } from "@clockgrove/groveconvert";
import type {
  Anchor as CanonicalAnchor,
  CanonicalDocument,
  Segment,
} from "@clockgrove/groveconvert";
import { plainDocument } from "./canonical.ts";
import { passages, type Passage, type PassageModel } from "./passages.ts";
import { GroveIndexError } from "./errors.ts";
import { type Anchor, type LoadedView, sha256Hex } from "./source.ts";

const IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);

export const viewAnchor = (a: CanonicalAnchor): Anchor => {
  if (a.page !== undefined) return a.bbox ? { page: a.page, bbox: a.bbox } : { page: a.page };
  if (a.section !== undefined) return { section: [a.section] };
  if (a.startS !== undefined) return { startS: a.startS, endS: a.endS };
  if (a.sheet !== undefined) return { sheet: a.sheet, range: a.range };
  if (a.slide !== undefined) return { slide: a.slide };
  return { fragment: a.fragment };
};

/** Where a passage is: its page, slide or cells, or else the headings it stands under. */
function passageAnchor({ anchors, headings }: Passage): Anchor | undefined {
  const pages = anchors.filter((a) => a.page !== undefined);
  // A box around the first of several blocks would point at too little.
  if (pages[0] && pages.length > 1) return { page: pages[0].page };
  const place = pages[0] ?? anchors.find((a) => a.slide !== undefined || a.sheet !== undefined);
  if (place) return viewAnchor(place);
  if (headings.length > 0) return { section: headings };
  return anchors[0] && viewAnchor(anchors[0]);
}

/** The document with line breaks in place of what was said, which keeps the offsets of its other segments. */
function without(doc: CanonicalDocument, spoken: Uint8Array, segments: Segment[]) {
  const { markdown } = doc;
  let rest = "";
  for (let from = 0; from < markdown.length; ) {
    const said = spoken[from];
    const end = spoken.indexOf(said ? 0 : 1, from);
    const to = end < 0 ? markdown.length : end;
    rest += said ? "\n".repeat(to - from) : markdown.slice(from, to);
    from = to;
  }
  return { ...doc, markdown: rest, segments };
}

export function viewsOf(
  doc: CanonicalDocument,
  assetBytes: Record<string, Uint8Array> = {},
  id = "",
  model?: PassageModel,
): LoadedView[] {
  const { markdown } = doc;
  const anchorById = new Map(doc.anchors.map((a) => [a.id, a]));
  const title = doc.metadata.title?.trim() || id;
  const views: LoadedView[] = [];

  // What was said is found at its moment, so each timed segment is a view of its own.
  const untimed: Segment[] = [];
  const spoken = new Uint8Array(markdown.length);
  for (const segment of doc.segments) {
    const { start, end, anchors } = segment;
    const time = anchors.map((a) => anchorById.get(a)).find((a) => a?.startS !== undefined);
    if (!time) {
      untimed.push(segment);
      continue;
    }
    spoken.fill(1, start, end);
    const said = plainDocument(markdownToText(markdown.slice(start, end)));
    for (const { plain, context } of passages(said, [title], model)) {
      const view = `t${views.length}`;
      views.push({ view, kind: "transcript", text: plain, context, anchor: viewAnchor(time) });
    }
  }

  // The text around it is cut as any other text.
  const around = views.length > 0 ? without(doc, spoken, untimed) : doc;
  const cut = passages(around, [title], model).filter((p) => !p.path.length);
  const places = cut.map((p) => ({ ...p, anchor: passageAnchor(p) }));
  let cells = 0;
  let texts = 0;
  for (const { text: cutText, plain, context, anchor } of places) {
    const text = around === doc ? cutText : cutText.replace(/^\n+/, "").replace(/\n{3,}/g, "\n\n");
    const view = anchor && "sheet" in anchor ? `r${cells++}` : `m${texts++}`;
    views.push({
      view,
      kind: "text",
      text,
      ...(plain !== text && { plain }),
      context,
      ...(anchor && { anchor }),
    });
  }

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
    const at = markdown.indexOf(asset.name);
    const anchor = explicit
      ? viewAnchor(explicit)
      : places.find((p) => p.start <= at && at < p.end)?.anchor;
    views.push({
      view: `i${m++}`,
      kind: "image",
      ...(anchor && { anchor }),
      ...(image && { image }),
      ...(asset.sha256 && { sha256: asset.sha256 }),
    });
  }

  return views;
}
