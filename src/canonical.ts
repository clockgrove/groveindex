import { canonicalDocumentSchema } from "@clockgrove/groveconvert";
import type { Anchor, CanonicalDocument, Segment } from "@clockgrove/groveconvert";
import Ajv2020 from "ajv/dist/2020.js";
import type { ValidateFunction } from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import { parse } from "csv-parse/sync";
import { GroveIndexError } from "./errors.ts";
import { packageVersion } from "./version.ts";

let validator: ValidateFunction | undefined;

function schemaValidator(): ValidateFunction {
  if (validator === undefined) {
    const ajv = new Ajv2020.default({ allErrors: true, strict: false });
    addFormats.default(ajv);
    validator = ajv.compile(canonicalDocumentSchema);
  }
  return validator;
}

function refuse(id: string, message: string, extra: Record<string, unknown> = {}): never {
  throw new GroveIndexError(
    "invalid_input",
    `Document "${id}" is not a canonical document: ${message}.`,
    { details: { id, ...extra } },
  );
}

/** Validate a value against the canonical document schema and its cross-references. */
export function checkCanonical(id: string, value: unknown): CanonicalDocument {
  const validate = schemaValidator();
  if (!validate(value)) {
    const errors = (validate.errors ?? []).map((e) => ({
      path: e.instancePath,
      message: e.message ?? "is invalid",
    }));
    const first = errors[0];
    refuse(id, first === undefined ? "invalid" : `${first.path} ${first.message}`.trim(), {
      errors,
    });
  }
  const doc = value as CanonicalDocument;
  const anchorIds = new Set<string>();
  for (const anchor of doc.anchors) {
    if (anchorIds.has(anchor.id)) refuse(id, `anchor id "${anchor.id}" is repeated`);
    anchorIds.add(anchor.id);
    if (anchor.startS !== undefined && anchor.endS !== undefined && anchor.endS < anchor.startS) {
      refuse(id, `anchor "${anchor.id}" ends before it starts`);
    }
  }
  const assetIds = new Set<string>();
  for (const asset of doc.assets) {
    if (assetIds.has(asset.id)) refuse(id, `asset id "${asset.id}" is repeated`);
    assetIds.add(asset.id);
  }
  doc.segments.forEach((segment, i) => {
    if (segment.start > segment.end || segment.end > doc.markdown.length) {
      refuse(id, `segment ${i} range ${segment.start}-${segment.end} is outside the markdown`);
    }
    for (const ref of segment.anchors) {
      if (!anchorIds.has(ref)) refuse(id, `segment ${i} names unknown anchor "${ref}"`);
    }
  });
  for (const warning of doc.warnings) {
    if (warning.anchor !== undefined && !anchorIds.has(warning.anchor)) {
      refuse(id, `warning "${warning.code}" names unknown anchor "${warning.anchor}"`);
    }
  }
  return doc;
}

function document(
  mediaType: string,
  converter: string,
  markdown: string,
  anchors: Anchor[] = [],
  segments: Segment[] = [],
): CanonicalDocument {
  return {
    markdown,
    metadata: { mediaType },
    anchors,
    segments,
    assets: [],
    warnings: [],
    producer: { name: "groveindex", version: packageVersion, converter, leavesMachine: false },
  };
}

/** Join texts with blank lines, giving each text's range and its anchor. */
function assemble(
  mediaType: string,
  converter: string,
  entries: { text: string; anchor: Anchor }[],
): CanonicalDocument {
  let markdown = "";
  const segments: Segment[] = [];
  entries.forEach((entry, i) => {
    if (i > 0) markdown += "\n\n";
    const start = markdown.length;
    markdown += entry.text;
    segments.push({ start, end: markdown.length, anchors: [entry.anchor.id] });
  });
  return document(
    mediaType,
    converter,
    markdown,
    entries.map((e) => e.anchor),
    segments,
  );
}

const TIMING =
  /^\s*((?:\d+:)?\d{1,2}:\d{2}[.,]\d{3})\s+-->\s+((?:\d+:)?\d{1,2}:\d{2}[.,]\d{3})(?:\s|$)/;

function seconds(stamp: string): number {
  const parts = stamp.replace(",", ".").split(":").map(Number);
  return parts.reduce((total, part) => total * 60 + part, 0);
}

/** WebVTT's cue markup: class, italic, bold, underline, ruby, voice and language spans, and timestamps. */
const VTT_TAG =
  /<\/(?:c|i|b|u|ruby|rt|v|lang)>|<(?:c|i|b|u|ruby|rt|v|lang)(?:\.[\w.-]*)?(?:[ \t][^<>]*)?>|<(?:\d+:)?\d{2}:\d{2}\.\d{3}>/g;
const VTT_ENTITIES: Record<string, string> = {
  "&amp;": "&",
  "&lt;": "<",
  "&gt;": ">",
  "&nbsp;": "\u00a0",
  "&lrm;": "\u200e",
  "&rlm;": "\u200f",
};

/** A VTT cue line's text: its cue tags removed and its character references decoded, in one pass. */
function vttText(line: string): string {
  return line
    .replace(VTT_TAG, "")
    .replace(/&(?:amp|lt|gt|nbsp|lrm|rlm);/g, (e) => VTT_ENTITIES[e] ?? e);
}

function convertCues(text: string, mediaType: string, converter: string): CanonicalDocument {
  const entries: { text: string; anchor: Anchor }[] = [];
  const blocks = text
    .replace(/^\uFEFF/, "")
    .replace(/\r\n?/g, "\n")
    .split(/\n{2,}/);
  for (const block of blocks) {
    const lines = block.split("\n");
    const at = lines.findIndex((line) => TIMING.test(line));
    if (at < 0 || at > 1 || /^(WEBVTT|NOTE|STYLE|REGION)(\s|$)/.test(lines[0] ?? "")) continue;
    const match = TIMING.exec(lines[at] ?? "");
    if (match === null) continue;
    const cueText = lines
      .slice(at + 1)
      .map((line) => (converter === "vtt" ? vttText(line) : line).trim())
      .filter((line) => line !== "")
      .join(" ");
    entries.push({
      text: cueText,
      anchor: {
        id: `t${entries.length}`,
        startS: seconds(match[1] ?? ""),
        endS: seconds(match[2] ?? ""),
      },
    });
  }
  return assemble(mediaType, converter, entries);
}

function columnLetters(count: number): string {
  let n = count;
  let letters = "";
  while (n > 0) {
    n -= 1;
    letters = String.fromCharCode(65 + (n % 26)) + letters;
    n = Math.floor(n / 26);
  }
  return letters || "A";
}

function convertCsv(id: string, text: string): CanonicalDocument {
  let rows: string[][];
  try {
    // Blank lines stay rows, so every record's range is its row in the sheet.
    rows = parse(text, { relax_column_count: true, bom: true });
  } catch (cause) {
    throw new GroveIndexError("invalid_input", `Document "${id}" is not valid CSV.`, {
      details: { id },
      cause,
    });
  }
  const header = rows[0] ?? [];
  const entries: { text: string; anchor: Anchor }[] = [];
  rows.slice(1).forEach((row, i) => {
    const rowNumber = i + 2;
    if (row.every((value) => value === "")) return;
    const lines: string[] = [];
    row.forEach((value, column) => {
      if (value === "") return;
      const label = header[column] || columnLetters(column + 1);
      lines.push(`${label}: ${value}`);
    });
    entries.push({
      text: lines.join("\n"),
      anchor: {
        id: `r${rowNumber}`,
        sheet: id,
        range: `A${rowNumber}:${columnLetters(row.length)}${rowNumber}`,
      },
    });
  });
  return assemble("text/csv", "csv", entries);
}

/** These bodies are already text. No format parser is needed to attach provenance. */
export function wrapText(
  id: string,
  body: Uint8Array,
  mediaType: "text/markdown" | "text/plain",
): CanonicalDocument {
  const converter = mediaType === "text/markdown" ? "markdown" : "text";
  return checkCanonical(id, document(mediaType, converter, new TextDecoder().decode(body)));
}

/** Convert a document's bytes to a canonical document by its bare media type. */
export function convert(id: string, body: Uint8Array, mediaType: string): CanonicalDocument {
  const text = () => new TextDecoder().decode(body);
  let result: CanonicalDocument;
  switch (mediaType) {
    case "text/markdown":
    case "text/plain":
      return wrapText(id, body, mediaType);
    case "application/json":
      result = document(mediaType, "json", text());
      break;
    case "text/vtt":
      result = convertCues(text(), mediaType, "vtt");
      break;
    case "application/x-subrip":
    case "text/srt":
      result = convertCues(text(), mediaType, "srt");
      break;
    case "text/csv":
      result = convertCsv(id, text());
      break;
    default:
      throw new GroveIndexError(
        "unsupported_media",
        `Document "${id}" has media type "${mediaType}", which cannot be converted.`,
        { details: { id, mediaType } },
      );
  }
  return checkCanonical(id, result);
}
