/** The HTTP wire of the index contract: operation names, request schemas, and how errors cross. */
import type { CanonicalDocument } from "@clockgrove/groveconvert";
import { z } from "zod";
import type {
  GetRequest,
  HeldDocumentsRequest,
  ListRequest,
  PutDocument,
  PutOptions,
} from "./contract/documents.ts";
import type { Example, FindQuery, OutliersRequest } from "./contract/find.ts";
import type { StatusOptions } from "./contract/status.ts";
import type { HeldViewsRequest, SyncRequest } from "./contract/sync.ts";
import { TEXT_KINDS } from "./portable.ts";
import type { Operation } from "./routes.ts";
import type { FilterTerm } from "./store.ts";

export * from "./routes.ts";

export const DEFAULT_KEY_VARIABLE = "GROVEINDEX_API_KEY";

export const viewKindSchema = z.enum(["image", "audio", "video", ...TEXT_KINDS]);

const vector = z.array(z.number());
const fieldValue = z.union([z.string(), z.number(), z.array(z.string())]);
const scalar = z.union([z.string(), z.number(), z.boolean()]);

const vectorsBySpace = z.record(z.string(), vector);

/** The attachments, outermost first, a passage of an email lies in. */
const attachment = { attachment: z.array(z.string()).min(1).optional() };

/** An anchor: where a passage lies in its document. */
export const anchor = z.union([
  z.strictObject({ startS: z.number(), endS: z.number(), ...attachment }),
  z.strictObject({
    page: z.number(),
    bbox: z.tuple([z.number(), z.number(), z.number(), z.number()]).optional(),
    ...attachment,
  }),
  z.strictObject({ section: z.array(z.string()), ...attachment }),
  z.strictObject({ sheet: z.string(), range: z.string(), ...attachment }),
  z.strictObject({ slide: z.number(), ...attachment }),
  z.strictObject({ fragment: z.string(), ...attachment }),
]);

const syncDocument = z.strictObject({
  id: z.string(),
  uri: z.string(),
  version: z.string(),
  keep: z.boolean().optional(),
  text: z.string().optional(),
  textInViews: z.boolean().optional(),
  passageTitle: z.string().optional(),
  fields: z.record(z.string(), fieldValue).optional(),
  sidecar: z.record(z.string(), fieldValue.or(z.boolean())).optional(),
  provenance: z
    .strictObject({
      via: z.string().optional(),
      sourceUri: z.string().optional(),
      retrievedAt: z.string().optional(),
      pushedAt: z.string().optional(),
      client: z.strictObject({ name: z.string(), version: z.string() }).optional(),
      sourcePath: z.string().optional(),
      sha256: z.string().optional(),
      size: z.number().optional(),
      mediaType: z.string().optional(),
      converter: z.strictObject({ id: z.string(), revision: z.string() }).optional(),
    })
    .optional(),
  content: z
    .strictObject({
      sha256: z.string(),
      secretsRemoved: z.number().int().nonnegative().optional(),
      views: z.array(
        z.strictObject({
          view: z.string(),
          kind: viewKindSchema.optional(),
          anchor: anchor.optional(),
          sha256: z.string(),
          mediaType: z.string().optional(),
          pixels: z.number().int().nonnegative().optional(),
          seconds: z.number().nonnegative().optional(),
          image: z.string().optional(),
          audio: z.string().optional(),
          video: z.string().optional(),
          part: z.string().optional(),
          at: z.number().int().nonnegative().optional(),
          bytes: z.number().int().positive().optional(),
          text: z.string().optional(),
          plain: z.string().optional(),
          context: z.string().optional(),
          vectors: vectorsBySpace.optional(),
        }),
      ),
      textVectors: vectorsBySpace.optional(),
    })
    .optional(),
});

const syncRequest = z.strictObject({
  documents: z.array(syncDocument),
  head: z.string().optional(),
  rebuild: z.boolean().optional(),
  vectorsBy: z.array(z.strictObject({ id: z.string(), revision: z.string() })).optional(),
  origin: z.string().optional(),
  transcriber: z.string().optional(),
});

const hash = z.string().regex(/^[a-f0-9]{64}$/);
const example = z.union([
  z.strictObject({ sha256: hash }),
  z.strictObject({ id: z.string() }),
  z.strictObject({ uri: z.string() }),
  z.strictObject({ image: z.string() }),
  z.strictObject({ audio: z.string() }),
  z.strictObject({ vector, space: z.string().optional() }),
]);

const filterField = z.strictObject({ field: z.string() });
export const filterTerm = z.union([
  filterField.extend({
    op: z.enum(["=", "!=", "<", ">", "<=", ">=", "has"]),
    value: scalar,
  }),
  filterField.extend({ op: z.literal("in"), value: z.array(scalar) }),
]);

const findQuery = z.strictObject({
  merge: z
    .strictObject({
      limit: z.number().int().positive().optional(),
      examples: z.array(z.number().int().nonnegative()),
    })
    .optional()
    .describe(
      "Internal: set by findAcross when it merges indexes. Outside the 1.x promise; it may change or go in any release.",
    ),
  words: z.string().optional(),
  like: z.union([example, z.array(example)]).optional(),
  where: z.union([z.string(), z.array(z.string())]).optional(),
  filter: z.array(filterTerm).optional(),
  limit: z.number().int().positive().optional(),
  mode: z.enum(["hybrid", "keyword", "vector"]).optional(),
  perValue: z
    .strictObject({ field: z.string(), limit: z.number().int().positive() })
    .optional()
    .describe(
      "Keep at most limit hits per declared field value across all pages after reranking. Documents without a value are unlimited.",
    ),
  minScore: z.number().optional(),
  include: z.array(z.literal("documentText")).optional(),
  passages: z.number().int().min(1).max(20).optional(),
  context: z.number().int().min(0).max(200_000).optional(),
  cursor: z.string().min(1).optional(),
  embedQuery: z.boolean().optional(),
});

const budget = { deadlineMs: z.number().int().nonnegative().optional() };
type Budget = { deadlineMs?: number };
const statusOptions = z.strictObject({ checkDrift: z.boolean().optional() });
const heldViews = z.strictObject({
  views: z.array(z.string()),
  kind: z.enum(["image", "audio", "video"]).optional(),
});
const exampleVector = z.strictObject({
  example,
  filter: z.array(filterTerm).optional(),
  space: z.string().optional(),
  embedQuery: z.boolean().optional(),
});
const read = findQuery.pick({ where: true, filter: true }).extend(budget);
const heldDocuments = read.extend({ ids: z.array(z.string()) });
const outliers = z.strictObject({
  ids: z.array(z.string()),
  filter: z.array(filterTerm).optional(),
});

/** A document put over the wire: the server reads no path, so it has no `file`. */
export const putDocument = z
  .strictObject({
    id: z.string(),
    markdown: z.string().optional(),
    bytes: z.string().optional(),
    mediaType: z.string().optional(),
    uri: z.string().optional(),
    fields: z.record(z.string(), fieldValue).optional(),
    metadata: z.record(z.string(), z.unknown()).optional(),
    document: z.record(z.string(), z.unknown()).optional() as unknown as z.ZodOptional<
      z.ZodType<CanonicalDocument>
    >,
    assetBytes: z.record(z.string(), z.string()).optional(),
    screenshot: z.string().optional(),
    collection: z.string().optional(),
    via: z.string().optional(),
    sourceUri: z.string().optional(),
    retrievedAt: z.string().optional(),
  })
  .strict();
const hashDocument = putDocument
  .omit({ markdown: true, bytes: true, document: true, assetBytes: true, screenshot: true })
  .extend({
    view: z.literal("").optional(),
    sha256: z.string().regex(/^[a-f0-9]{64}$/),
    mediaType: z.string(),
  });
const urlDocument = hashDocument
  .omit({ view: true, sha256: true })
  .extend({ url: z.url({ protocol: /^https$/ }) });
const httpDocument = z.union([putDocument, hashDocument, urlDocument]);
type HttpDocument = PutDocument | z.infer<typeof hashDocument> | z.infer<typeof urlDocument>;
const put = z.strictObject({
  documents: z.union([httpDocument, z.array(httpDocument)]),
  client: z.strictObject({ name: z.string(), version: z.string() }).optional(),
  transcriber: z.string().optional(),
  job: z.boolean().optional(),
  runId: z.string().optional(),
});
const byIds = z.strictObject({ ids: z.union([z.string(), z.array(z.string())]) });
const byFilter = z.strictObject({ filter: z.array(filterTerm).min(1) });
const update = {
  fields: z.record(z.string(), fieldValue).refine((fields) => Object.keys(fields).length > 0),
};
const patch = z.union([byIds.extend(update), byFilter.extend(update)]);
const remove = z.union([byIds, byFilter, z.strictObject({ all: z.literal(true) })]);

export interface RequestBodies {
  warm: Budget;
  describe: Budget;
  status: StatusOptions;
  sync: SyncRequest;
  pending: SyncRequest & Budget;
  "held-views": HeldViewsRequest;
  "held-documents": HeldDocumentsRequest;
  find: FindQuery;
  "example-vector": Budget & {
    example: Example;
    space?: string;
    embedQuery?: boolean;
    filter?: FilterTerm[];
  };
  outliers: OutliersRequest;
  get: GetRequest;
  list: ListRequest;
  media: Budget & { sha256: string; filter?: FilterTerm[] };
  put: {
    documents: HttpDocument | HttpDocument[];
    /** Index them in a job, whatever their number. */
    job?: boolean;
    /** Starts a new run of the same documents; see `IngestRequest.runId`. */
    runId?: string;
  } & PutOptions;
  patch: z.infer<typeof patch>;
  remove: z.infer<typeof remove>;
}

/** A find over several collections. */
export const FIND_SCHEMA: z.ZodType<
  FindQuery & { collections: string[]; skipWordEmbedding?: string[] }
> = findQuery.extend({
  ...budget,
  collections: z.array(z.string().min(1)).min(1),
  skipWordEmbedding: z
    .array(z.string().min(1))
    .optional()
    .describe("Collections that skip paid word embedding when embedQuery is omitted."),
});

export const REQUEST_SCHEMAS: { [K in Operation]: z.ZodType<RequestBodies[K]> } = {
  warm: z.strictObject(budget),
  describe: z.strictObject(budget),
  status: statusOptions.extend(budget),
  sync: syncRequest.extend({ callId: z.string().optional() }),
  pending: syncRequest.extend(budget),
  "held-views": heldViews.extend(budget),
  "held-documents": heldDocuments,
  find: findQuery.extend(budget),
  "example-vector": exampleVector.extend(budget),
  outliers: outliers.extend(budget),
  get: read.extend({
    id: z.string(),
    text: z
      .strictObject({
        view: z.string().optional(),
        offset: z.number().int().nonnegative().optional(),
        limit: z.number().int().min(1).max(200_000).optional(),
      })
      .optional(),
  }),
  list: read.extend({
    limit: z.number().int().positive().optional(),
    offset: z.number().int().nonnegative().optional(),
  }),
  media: z.strictObject({ ...budget, sha256: hash, filter: z.array(filterTerm).optional() }),
  put,
  patch,
  remove,
};

/** The issues of an invalid body that its answer names, and the unknown keys of one of them. */
const NAMED_ISSUES = 10;

/** The parts of a schema's definition that hold others. */
interface Definition {
  type: string;
  shape?: Record<string, z.ZodType>;
  element?: z.ZodType;
  valueType?: z.ZodType;
  innerType?: z.ZodType;
  options?: z.ZodType[];
}

/**
 * The issues of the first bad entry of a list or record in a body, or none. Zod reports every bad
 * entry, and a report takes hundreds of times the memory of the entry.
 */
function badEntry(schema: z.ZodType, value: unknown, path: PropertyKey[]): z.core.$ZodIssue[] {
  const def = schema._zod.def as unknown as Definition;
  if (def.innerType) return badEntry(def.innerType, value, path);
  if (def.options) {
    const found = def.options.map((option) => badEntry(option, value, path));
    const bad = found.find((issues) => issues.length > 0);
    // What is bad for one option can be right for another, which is then cheap to check.
    const fits = (option: z.ZodType, i: number) =>
      found[i]!.length === 0 && option.safeParse(value).success;
    return bad && !def.options.some(fits) ? bad : [];
  }
  if (typeof value !== "object" || value === null) return [];
  if (def.shape) {
    if (Array.isArray(value)) return [];
    for (const [key, inner] of Object.entries(def.shape)) {
      const issues = badEntry(inner, (value as Record<string, unknown>)[key], [...path, key]);
      if (issues.length > 0) return issues;
    }
    return [];
  }
  const inner = def.type === "array" ? def.element : def.valueType;
  if (!inner || Array.isArray(value) !== (def.type === "array")) return [];
  // A list's own indexes, since naming them all takes more memory than the list.
  const keys = Array.isArray(value) ? value.keys() : Object.keys(value);
  for (const key of keys) {
    const entry = (value as Record<PropertyKey, unknown>)[key];
    const at = [...path, key];
    const issues = badEntry(inner, entry, at);
    if (issues.length > 0) return issues;
    const { error } = inner.safeParse(entry);
    if (error) return error.issues.map((issue) => ({ ...issue, path: [...at, ...issue.path] }));
  }
  return [];
}

/** An issue with no more unknown keys than an answer names. */
function briefly(issue: z.core.$ZodIssue): z.core.$ZodIssue {
  if (issue.code === "invalid_union")
    return { ...issue, errors: issue.errors.map((branch) => branch.map(briefly)) as never };
  if (issue.code !== "unrecognized_keys" || issue.keys.length <= NAMED_ISSUES) return issue;
  const message = `${issue.keys.length} unrecognized keys`;
  return { ...issue, keys: issue.keys.slice(0, NAMED_ISSUES), message };
}

const named = (issues: z.core.$ZodIssue[]) => issues.slice(0, NAMED_ISSUES).map(briefly);

/** A request's body checked against its schema, or the first of its issues. */
export function checkBody<T>(
  schema: z.ZodType<T>,
  json: unknown,
): { data: T; issues?: undefined } | { issues: z.core.$ZodIssue[] } {
  const bad = badEntry(schema, json, []);
  if (bad.length > 0) return { issues: named(bad) };
  const { data, error } = schema.safeParse(json);
  return error ? { issues: named(error.issues) } : { data: data as T };
}
