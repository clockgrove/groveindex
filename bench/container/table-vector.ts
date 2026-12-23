import { connect } from "@lancedb/lancedb";

/** A document's vector as the index's table in a bucket holds it. */
export async function tableVector(
  uri: string,
  storageOptions: Record<string, string>,
  id: string,
): Promise<Float32Array> {
  const db = await connect(uri, { storageOptions });
  try {
    const name = (await db.tableNames()).find((table) => table.startsWith("rows_"));
    if (!name) throw new Error("The index has no rows.");
    const table = await db.openTable(name);
    const column = (await table.schema()).fields.find((f) => f.name.startsWith("vec_"))?.name;
    if (!column) throw new Error("The rows have no vectors.");
    const [row] = await table
      .query()
      .where(`id = '${id}' AND ${column} IS NOT NULL`)
      .select([column])
      .limit(1)
      .toArray();
    if (!row) throw new Error(`"${id}" has no vector.`);
    return Float32Array.from(row[column].toArray());
  } finally {
    db.close();
  }
}
