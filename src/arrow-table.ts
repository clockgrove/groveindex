import { createRequire } from "node:module";
import { setImmediate } from "node:timers/promises";
import type * as Lance from "@lancedb/lancedb";
import type * as Arrow from "apache-arrow";

/**
 * The Arrow that LanceDB itself loads. A table made of its columns and of another copy's loses
 * values without an error.
 */
const lanceArrow = () =>
  createRequire(import.meta.resolve("@lancedb/lancedb"))("apache-arrow") as typeof Arrow;

/** The Arrow column of these vectors, or nothing when the field holds something else. */
function vectorColumn(
  { DataType, makeData, makeVector }: typeof Arrow,
  { type }: Arrow.Field,
  values: unknown[],
): Arrow.Vector | undefined {
  const fixed = DataType.isFixedSizeList(type);
  if (!fixed && !DataType.isList(type)) return undefined;
  const item = type.children[0]?.type;
  if (!DataType.isFloat(item) || item.precision !== 1) return undefined;
  const offsets = new Int32Array(values.length + 1);
  const present = new Uint8Array(Math.ceil(values.length / 8));
  let nullCount = 0;
  for (const [i, value] of values.entries()) {
    const typed = value instanceof Float32Array;
    if (value != null && !(typed && (!fixed || value.length === type.listSize))) return undefined;
    if (typed) present[i >> 3]! |= 1 << (i & 7);
    else nullCount++;
    offsets[i + 1] = offsets[i]! + (fixed ? type.listSize : typed ? value.length : 0);
  }
  const data = new Float32Array(offsets[values.length]!);
  for (const [i, value] of values.entries())
    if (value instanceof Float32Array) data.set(value, offsets[i]);
  const child = makeData({ type: item, data });
  const own = { length: values.length, nullCount, ...(nullCount > 0 && { nullBitmap: present }) };
  return fixed
    ? makeVector(makeData({ type, ...own, child }))
    : makeVector(makeData({ type, ...own, valueOffsets: offsets, child }));
}

/**
 * The table `makeArrowTable` makes of the records, a column at a time, so that the process answers
 * others between two of them. A column of `Float32Array`s is copied whole: LanceDB reads it number by
 * number, which takes longer than all the others together.
 */
export async function arrowTable(
  lancedb: typeof Lance,
  records: Record<string, unknown>[],
  given: Arrow.Schema,
): Promise<Arrow.Table> {
  const arrow = lanceArrow();
  const { schema } = lancedb.makeArrowTable([], { schema: given });
  const columns: Record<string, Arrow.Vector> = {};
  for (const field of schema.fields) {
    const values = records.map((r) => r[field.name]);
    // LanceDB leaves out a column that no record has, such as that of a field no longer declared.
    if (values.every((value) => value === undefined)) continue;
    columns[field.name] =
      vectorColumn(arrow, field, values) ??
      lancedb
        .makeArrowTable(
          values.map((value) => ({ [field.name]: value })),
          { schema: new arrow.Schema([field]) },
        )
        .getChildAt(0)!;
    await setImmediate();
  }
  const fields = schema.fields.filter(({ name }) => name in columns);
  return new arrow.Table(new arrow.Schema(fields, schema.metadata), columns);
}

/** The records as whole rows of a table: a column that a record leaves out is null. */
export async function rowsFor(
  lancedb: typeof Lance,
  table: Lance.Table,
  records: Record<string, unknown>[],
): Promise<Arrow.Table> {
  const schema = await table.schema();
  const blank = Object.fromEntries(schema.fields.map(({ name }) => [name, null]));
  const whole = records.map((record) => ({ ...blank, ...record }));
  return arrowTable(lancedb, whole, schema);
}
