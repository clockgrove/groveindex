import { canonicalDocumentSchema, serialize } from "@clockgrove/groveconvert";
import type { CanonicalDocument } from "@clockgrove/groveconvert";
import Ajv2020 from "ajv/dist/2020.js";
import type { ValidateFunction } from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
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

/** Markdown a caller already has, as a document. A file's bytes are GroveConvert's to read. */
export function wrapMarkdown(markdown: string): CanonicalDocument {
  return {
    markdown,
    metadata: { mediaType: "text/markdown" },
    anchors: [],
    segments: [],
    assets: [],
    warnings: [],
    producer: {
      name: "groveindex",
      version: packageVersion,
      converter: "markdown",
      leavesMachine: false,
    },
  };
}

/** Text with no markup, as a document whose plain text it is. */
export function plainDocument(text: string): CanonicalDocument {
  const children = text
    .split(/\n\s*\n/)
    .filter((block) => block.trim() !== "")
    .map((block) => ({
      type: "paragraph" as const,
      children: block
        .split(/\r?\n/)
        .flatMap((value, i) => [
          ...(i > 0 ? [{ type: "break" as const }] : []),
          { type: "text" as const, value },
        ]),
    }));
  return wrapMarkdown(serialize({ type: "root", children }).markdown);
}
