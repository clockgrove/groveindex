/**
 * Reads the one fact of LanceDB's table files that its client does not tell: which data files still
 * hold values that a later write of some columns has replaced. LanceDB is pinned exactly.
 * The format: https://lance.org/format/table/
 */

/** The name of the file that describes a version of a table, in the table's folder. */
export const manifestName = (version: number): string =>
  `_versions/${String(2n ** 64n - 1n - BigInt(version)).padStart(20, "0")}.manifest`;

/** The varints of a protobuf message, one after the other. */
function* varints(bytes: Buffer): Generator<bigint> {
  let value = 0n;
  let shift = 0n;
  for (const byte of bytes) {
    value |= BigInt(byte & 127) << shift;
    shift += 7n;
    if (byte & 128) continue;
    yield value;
    value = shift = 0n;
  }
}

/** The fields of a protobuf message: numbers, and the bytes of texts, lists and messages. */
function* message(bytes: Buffer): Generator<[field: number, value: bigint | Buffer]> {
  let at = 0;
  const number = () => {
    const from = at;
    while (bytes[at++]! & 128);
    return varints(bytes.subarray(from, at)).next().value!;
  };
  while (at < bytes.length) {
    const tag = Number(number());
    const kind = tag & 7;
    if (kind === 0) yield [tag >> 3, number()];
    else if (kind === 1) at += 8;
    else if (kind === 5) at += 4;
    else if (kind === 2) {
      const size = Number(number());
      yield [tag >> 3, bytes.subarray(at, (at += size))];
    } else throw new Error("Unsupported Lance manifest");
  }
}

const parts = (bytes: Buffer, wanted: number) =>
  [...message(bytes)].flatMap(([field, value]) =>
    field === wanted && typeof value !== "bigint" ? [value] : [],
  );

/** A column of a data file whose values are in a later file. */
const REPLACED = -2n;

/** The fragments with a data file that still holds replaced values of a column. */
export function fragmentsWithReplacedValues(manifest: Buffer): string[] {
  if (manifest.subarray(-4).toString() !== "LANC") throw new Error("Unsupported Lance manifest");
  const at = Number(manifest.readBigUInt64LE(manifest.length - 16));
  const body = manifest.subarray(at + 4, at + 4 + manifest.readUInt32LE(at));
  return parts(body, 2)
    .filter((fragment) =>
      parts(fragment, 2).some((file) =>
        parts(file, 2).some((columns) =>
          [...varints(columns)].some((column) => BigInt.asIntN(32, column) === REPLACED),
        ),
      ),
    )
    .map((fragment) => {
      // Protobuf leaves out a zero.
      const id = [...message(fragment)].find(([field]) => field === 1)?.[1];
      return String(id ?? 0);
    });
}
