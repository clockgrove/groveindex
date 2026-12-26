import { markdownToText } from "@clockgrove/groveconvert";
import type {
  Anchor as CanonicalAnchor,
  CanonicalDocument,
  Segment,
} from "@clockgrove/groveconvert";
import { plainDocument } from "./canonical.ts";
import { passages, type Passage, type PassageModel } from "./passages.ts";
import type { Anchor, LoadedView } from "./source.ts";

export const IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);

/** What cutting a document gives: its text views, and where each of its pictures stands. */
export interface Cut {
  views: LoadedView[];
  pictures: (Anchor | undefined)[];
}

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

/** The document with line breaks in place of separately indexed segments, which keeps the offsets of its other segments. */
function without(doc: CanonicalDocument, excluded: Uint8Array, segments: Segment[]) {
  const { markdown } = doc;
  let rest = "";
  for (let from = 0; from < markdown.length; ) {
    const skip = excluded[from];
    const end = excluded.indexOf(skip ? 0 : 1, from);
    const to = end < 0 ? markdown.length : end;
    rest += skip ? "\n".repeat(to - from) : markdown.slice(from, to);
    from = to;
  }
  return { ...doc, markdown: rest, segments };
}

/** Where an attachment's own anchor stands inside the email: its names, then its place, an empty section if it has none. */
const inAttachment = (anchor: Anchor | undefined, attachment: string[]): Anchor =>
  anchor ? { ...anchor, attachment } : { section: [], attachment };

const attachmentName = (parent: CanonicalDocument, child: CanonicalDocument, i: number) =>
  parent.assets.find((a) => a.id === child.asset)?.name ||
  child.metadata.title?.trim() ||
  `attachment ${i + 1}`;

/** The text views of one document, with the places of its text passages. */
function cutOne(doc: CanonicalDocument, titles: string[], model?: PassageModel) {
  const { markdown } = doc;
  const anchorById = new Map(doc.anchors.map((a) => [a.id, a]));
  const views: LoadedView[] = [];

  // Keep timed and generated segments separate, even when they share an anchor.
  const remaining: Segment[] = [];
  const excluded = new Uint8Array(markdown.length);
  for (const segment of doc.segments) {
    const { start, end, anchors } = segment;
    const places = anchors.map((a) => anchorById.get(a));
    const time = places.find((a) => a?.startS !== undefined);
    if (!time && segment.source !== "generated") {
      remaining.push(segment);
      continue;
    }
    excluded.fill(1, start, end);
    const place = time ?? places[0];
    const kind = segment.source ?? "transcript";
    const content = plainDocument(markdownToText(markdown.slice(start, end)));
    for (const { plain, context } of passages(content, titles, model)) {
      const view = `${kind === "generated" ? "g" : "t"}${views.length}`;
      views.push({ view, kind, text: plain, context, ...(place && { anchor: viewAnchor(place) }) });
    }
  }

  // The text around it is cut as any other text.
  const around = views.length > 0 ? without(doc, excluded, remaining) : doc;
  const cutPassages = passages(around, titles, model).filter((p) => !p.path.length);
  const places = cutPassages.map((p) => ({ ...p, anchor: passageAnchor(p) }));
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
  return { views, places, anchorById };
}

/** An archive is indexed by the names of its files, not their contents. */
const isArchive = (doc: CanonicalDocument) => doc.producer?.converter?.split("@")[0] === "archive";

/** The views of each attachment, depth first, named by the attachment's path. */
function cutChildren(
  doc: CanonicalDocument,
  titles: string[],
  names: string[],
  path: number[],
  model: PassageModel | undefined,
  out: LoadedView[],
) {
  if (isArchive(doc)) return;
  (doc.children ?? []).forEach((child, i) => {
    const here = [...path, i];
    const attachment = [...names, attachmentName(doc, child, i)];
    const inner = [...titles, attachment[attachment.length - 1]!];
    for (const view of cutOne(child, inner, model).views) {
      out.push({
        ...view,
        view: `a${here.join(".")}/${view.view}`,
        anchor: inAttachment(view.anchor, attachment),
      });
    }
    cutChildren(child, inner, attachment, here, model, out);
  });
}

export function cutDocument(doc: CanonicalDocument, id = "", model?: PassageModel): Cut {
  const { markdown } = doc;
  const title = doc.metadata.title?.trim() || id;
  const { views, places, anchorById } = cutOne(doc, [title], model);
  cutChildren(doc, [title], [], [], model, views);

  const pictures: (Anchor | undefined)[] = [];
  for (const asset of doc.assets) {
    if (!IMAGE_TYPES.has(asset.mediaType)) continue;
    const explicit = asset.anchor === undefined ? undefined : anchorById.get(asset.anchor);
    const at = markdown.indexOf(asset.name);
    pictures.push(
      explicit ? viewAnchor(explicit) : places.find((p) => p.start <= at && at < p.end)?.anchor,
    );
  }

  return { views, pictures };
}

/** The warnings of a document and of its attachments, each of an attachment's naming where it came from. */
export function documentWarnings(doc: CanonicalDocument): { code: string; message: string }[] {
  const out = (doc.warnings ?? []).map(({ code, message }) => ({ code, message }));
  const walk = (parent: CanonicalDocument, names: string[]) => {
    if (isArchive(parent)) return;
    (parent.children ?? []).forEach((child, i) => {
      const path = [...names, attachmentName(parent, child, i)];
      for (const { code, message } of child.warnings ?? []) {
        out.push({ code, message: `In attachment "${path.join(" › ")}": ${message}` });
      }
      walk(child, path);
    });
  };
  walk(doc, []);
  return out;
}
