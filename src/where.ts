import { GroveIndexError } from "./errors.ts";
import type { FieldType, Fields, FilterTerm, Scalar, SidecarFields, Store } from "./store.ts";

/** Fixed columns a filter may name besides the declared fields. */
const FIXED_FILTER_FIELDS = ["id", "uri", "path", "view"] as const;
/** Columns only the package filters by. */
const INTERNAL_COLUMNS = ["tree", "sha256", "key"] as const;
const OPS = ["!=", "<=", ">=", "=", "<", ">"] as const;
const NUMBER = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/;

const allowedFields = (fields: Fields): string[] => [
  ...Object.keys(fields),
  ...FIXED_FILTER_FIELDS,
];

function typeOf(field: string, fields: Fields): FieldType | undefined {
  if (Object.hasOwn(fields, field)) return fields[field];
  return (FIXED_FILTER_FIELDS as readonly string[]).includes(field) ? "string" : undefined;
}

function bad(filter: unknown, why: string, fields: Fields): GroveIndexError {
  return new GroveIndexError("invalid_input", `${why}.`, {
    hint: `Allowed fields: ${allowedFields(fields).join(", ")}.`,
    details: { filter },
  });
}

function parts(raw: string, fields: Fields) {
  const m = /[=<>!]/.exec(raw);
  if (!m) throw bad(raw, `Filter "${raw}" has no operator (=, !=, <, >)`, fields);
  const rest = raw.slice(m.index);
  const op = OPS.find((o) => rest.startsWith(o));
  if (!op) throw bad(raw, `Filter "${raw}" has no valid operator (=, !=, <, >)`, fields);
  const field = raw.slice(0, m.index).trim();
  const value = rest.slice(op.length).trim();
  if (field === "") throw bad(raw, `Filter "${raw}" has an empty field`, fields);
  return { field, op, value };
}

function parseOne(raw: string, fields: Fields): FilterTerm {
  const { field, op, value } = parts(raw, fields);
  const type = typeOf(field, fields);
  if (type === undefined) throw bad(raw, `Unknown filter field "${field}"`, fields);
  if (type === "strings") {
    if (op !== "=") throw bad(raw, `Filter "${raw}": ${field} only supports =`, fields);
    return { field, op: "has", value };
  }
  if (type === "number") {
    if (!NUMBER.test(value) || !Number.isFinite(Number(value))) {
      throw bad(raw, `Filter "${raw}" requires a finite numeric boundary`, fields);
    }
    return { field, op, value: Number(value) };
  }
  if (op === "<=" || op === ">=") {
    throw bad(raw, `Filter "${raw}": inclusive boundaries require a number field`, fields);
  }
  return { field, op, value };
}

export function parseWhere(filters: string | string[], fields: Fields): FilterTerm[] {
  return (Array.isArray(filters) ? filters : [filters]).map((f) => parseOne(f, fields));
}

function matchesSidecar(
  actual: SidecarFields[string],
  { field, op, value }: ReturnType<typeof parts>,
): boolean {
  if (Array.isArray(actual)) return op === "=" && actual.includes(value);
  if (typeof actual === "boolean")
    return (
      (value === "true" || value === "false") &&
      ((op === "=" && actual === (value === "true")) ||
        (op === "!=" && actual !== (value === "true")))
    );
  if (typeof actual === "number" && (!NUMBER.test(value) || !Number.isFinite(Number(value))))
    return false;
  if ((op === "<=" || op === ">=") && typeof actual !== "number") return false;
  return meetsTerm(actual, {
    field,
    op,
    value: typeof actual === "number" ? Number(value) : value,
  });
}

/**
 * Resolve per-document field types before taking any ranking's candidate pool. With `ids`, the
 * terms hold for those documents alone, and only they are read.
 */
export async function resolveWhere(
  filters: string | string[],
  fields: Fields,
  store: Store,
  tree: string,
  ids?: string[],
): Promise<FilterTerm[]> {
  const parsed = [filters].flat().map((raw) => ({ ...parts(raw, fields), raw }));
  if (parsed.every(({ field }) => (FIXED_FILTER_FIELDS as readonly string[]).includes(field)))
    return parseWhere(filters, fields);

  const rows = () =>
    store.query({
      filter: [
        { field: "tree", op: "=", value: tree },
        ...(ids ? [{ field: "id", op: "in" as const, value: ids }] : []),
      ],
      limit: Number.MAX_SAFE_INTEGER,
    });
  const all = store.sidecars ? undefined : await rows();
  const values = store.sidecars
    ? await store.sidecars(tree, ids)
    : new Map<string, SidecarFields>();
  for (const { row } of all ?? []) if (row.sidecar) values.set(row.id, row.sidecar);
  const names = new Set<string>();
  for (const fields of values.values()) for (const name of Object.keys(fields)) names.add(name);

  // Whether another document has the field decides if it is one at all.
  if (ids && parsed.some(({ field }) => !names.has(field) && typeOf(field, fields) === undefined))
    return resolveWhere(filters, fields, store, tree);

  const terms: FilterTerm[] = [];
  const dynamic = [];
  for (const part of parsed) {
    if (names.has(part.field)) dynamic.push(part);
    else terms.push(parseOne(part.raw, fields));
  }
  if (dynamic.length === 0) return terms;
  // A column and a sidecar can hold different types for the same name on different documents.
  // A document with no sidecar at all is missing the field too, so `!=` needs every document.
  if (dynamic.some(({ field, op }) => op === "!=" || Object.hasOwn(fields, field))) {
    for (const { row } of all ?? (await rows())) {
      values.set(row.id, { ...values.get(row.id), ...row.fields, ...row.sidecar });
    }
  }

  const matching: string[] = [];
  for (const [id, doc] of values) {
    const match = dynamic.every((part) => {
      const { field, op, value } = part;
      const actual = doc[field];
      if (actual === undefined) return op === "!=";
      if (fields[field] === "version" && typeof actual === "string" && (op === "<" || op === ">")) {
        const order = compareVersions(actual, value);
        return op === "<" ? order < 0 : order > 0;
      }
      return matchesSidecar(actual, part);
    });
    if (match) matching.push(id);
  }
  return [...terms, { field: "id", op: "in", value: matching }];
}

/** Validates structured terms against the declaration; returns them unchanged. */
export function checkTerms(terms: FilterTerm[], fields: Fields): FilterTerm[] {
  for (const t of terms) {
    const type = typeOf(t.field, fields);
    if (type === undefined) throw bad(t, `Unknown filter field "${t.field}"`, fields);
    const wrong = (why: string) => bad(t, `Filter on "${t.field}": ${why}`, fields);
    if (type === "strings") {
      if (t.op !== "has") throw wrong("a strings field only supports has");
    } else if (t.op === "has") throw wrong("has only applies to strings fields");
    else if ((t.op === "<=" || t.op === ">=") && type !== "number") {
      throw wrong("inclusive boundaries require a number field");
    }
    const values: unknown[] = t.op === "in" ? t.value : [t.value];
    const ok = (v: unknown) =>
      type === "number" ? typeof v === "number" && Number.isFinite(v) : typeof v === "string";
    if (!values.every(ok))
      throw wrong(`a ${type} field needs ${type === "number" ? "number" : "string"} values`);
  }
  return terms;
}

function literal(value: unknown, filter: FilterTerm): string {
  if (typeof value === "string") {
    if (value.includes("\u0000")) {
      throw new GroveIndexError("invalid_input", "Filter value contains a NUL character.", {
        details: { filter },
      });
    }
    return `'${value.replaceAll("'", "''")}'`;
  }
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  if (typeof value === "boolean") return value ? "true" : "false";
  throw new GroveIndexError("invalid_input", `Unsupported filter value for "${filter.field}".`, {
    details: { filter },
  });
}

/**
 * SQL for LanceDB; every column is quoted, so a camelCase declared name keeps its case. No row has
 * a value for the `missing` fields, which have no column.
 */
export function compileFilter(
  terms: FilterTerm[],
  fields: Fields,
  missing: string[] = [],
): string | undefined {
  if (terms.length === 0) return undefined;
  return terms
    .map((t) => {
      const internal = (INTERNAL_COLUMNS as readonly string[]).includes(t.field);
      const type = internal ? "string" : typeOf(t.field, fields);
      if (type === undefined) throw bad(t, "Unknown filter field", fields);
      const col = `\`${t.field}\``;
      if (type === "strings") {
        if (t.op !== "has") {
          throw new GroveIndexError("invalid_input", `${t.field} only supports the has operator.`, {
            details: { filter: t },
          });
        }
        if (missing.includes(t.field)) return "1 = 0";
        return `array_has(${col}, ${literal(t.value, t)})`;
      }
      if (t.op === "has") {
        throw new GroveIndexError("invalid_input", "Operator has only applies to strings fields.", {
          details: { filter: t },
        });
      }
      if (t.op === "in") {
        // An empty list keeps no row; SQL has no empty IN list.
        if (missing.includes(t.field)) return "1 = 0";
        if (t.value.length === 0) return `(${col} IS NULL AND ${col} IS NOT NULL)`;
        return `${col} IN (${t.value.map((v) => literal(v, t)).join(", ")})`;
      }
      const lit = literal(t.value, t);
      if (missing.includes(t.field)) return t.op === "!=" && !t.access ? "1 = 1" : "1 = 0";
      if (t.op === "!=" && !t.access) return `(${col} IS NULL OR ${col} != ${lit})`;
      return `${col} ${t.op} ${lit}`;
    })
    .join(" AND ");
}

/**
 * The order `<` and `>` filters compare version fields in: numeric collation, so "2" comes
 * before "10" and "v3" before "v10".
 */
export function compareVersions(a: string, b: string): number {
  return a.localeCompare(b, "en", { numeric: true });
}

/** Compare text by Unicode code point, like the tables on disk. */
function below(a: string | number, b: string | number): boolean {
  if (typeof a === "number" || typeof b === "number") return a < b;
  let i = 0;
  while (i < a.length && i < b.length) {
    const x = a.codePointAt(i)!;
    const y = b.codePointAt(i)!;
    if (x !== y) return x < y;
    i += x > 0xffff ? 2 : 1;
  }
  return a.length < b.length;
}

/** Whether a value meets a term. */
export function meetsTerm(v: unknown, t: FilterTerm): boolean {
  if (t.op === "has") return Array.isArray(v) && v.includes(String(t.value));
  if (t.op === "in") return v !== undefined && t.value.includes(v as Scalar);
  if (t.access && v === undefined) return false;
  if (t.op === "=") return v === t.value;
  if (t.op === "!=") return v !== t.value;
  if (v === undefined) return false;
  const [a, b] = [v as string | number, t.value as string | number];
  if (t.op === "<" || t.op === ">") return t.op === "<" ? below(a, b) : below(b, a);
  return t.op === "<=" ? !below(b, a) : !below(a, b);
}

/** Whether a row meets these terms on ordered versions, which no store can compare. */
export const meetsOrder = (values: SidecarFields, terms: FilterTerm[]): boolean =>
  terms.every(({ field, op, value }) => {
    const v = values[field];
    return (
      typeof v === "string" &&
      Math.sign(compareVersions(v, String(value))) === (op === "<" ? -1 : 1)
    );
  });

export const versionOrder = (t: FilterTerm, fields: Fields): boolean =>
  (t.op === "<" || t.op === ">") && fields[t.field] === "version";

/**
 * Replaces each `<` and `>` term on a `version` field with `in (...)`: of the values `valuesOf`
 * finds for it, those before (`<`) or after (`>`) the term's value by `compareVersions`. SQL and
 * JavaScript compare strings character by character, which puts "10" before "9". Other terms are
 * returned unchanged.
 */
export async function resolveOrdered(
  terms: FilterTerm[],
  fields: Fields,
  valuesOf: (field: string, others: FilterTerm[]) => Promise<Scalar[]>,
): Promise<FilterTerm[]> {
  const ordered = (t: FilterTerm) => versionOrder(t, fields);
  if (!terms.some(ordered)) return terms;
  const others = terms.filter((t) => !ordered(t));
  const out: FilterTerm[] = [];
  for (const t of terms) {
    if (!ordered(t)) {
      out.push(t);
      continue;
    }
    const sign = t.op === "<" ? -1 : 1;
    const keep = [...new Set(await valuesOf(t.field, others))].filter(
      (v) => Math.sign(compareVersions(String(v), String(t.value))) === sign,
    );
    out.push({
      field: t.field,
      op: "in",
      value: keep.sort((a, b) => compareVersions(String(a), String(b))),
    });
  }
  return out;
}
