/**
 * The files of one version of a LanceDB table, read from the version's manifest. LanceDB has no
 * call for this list, so the few fields it takes are read from the manifest's protobuf record here.
 * A manifest that could name a kind of file this reader does not know is refused.
 */
import { readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { GroveIndexError } from "./errors.ts";

/** A file of a table, named below the table's folder. Its size is absent where the manifest has none. */
export interface TableFile {
  path: string;
  size?: number;
}

/**
 * The feature flags whose files this reader finds: deletion files, row ids kept in the manifest,
 * the current data file format and the table's settings.
 */
const KNOWN_FLAGS = 0b1111n;

const refuse = (why: string) =>
  new GroveIndexError("index_format_unsupported", `This LanceDB table cannot be copied: ${why}.`, {
    hint: "This version of GroveIndex does not know the table's format. Use the version that wrote it.",
  });

type Value = bigint | Uint8Array;

/** The fields of one protobuf message, in order: numbers whole, everything else as bytes. */
function* fields(bytes: Uint8Array): Generator<[field: number, value: Value]> {
  let at = 0;
  const number = () => {
    let value = 0n;
    for (let shift = 0n; ; shift += 7n) {
      const byte = bytes[at++];
      if (byte === undefined) throw refuse("its manifest is cut short");
      value |= BigInt(byte & 127) << shift;
      if (byte < 128) return value;
    }
  };
  while (at < bytes.length) {
    const tag = Number(number());
    const kind = tag % 8;
    if (kind === 0) yield [tag >> 3, number()];
    else if (kind === 2) {
      const length = Number(number());
      yield [tag >> 3, bytes.subarray(at, at + length)];
      at += length;
    } else if (kind === 1) at += 8;
    else if (kind === 5) at += 4;
    else throw refuse("its manifest holds a record this reader cannot step over");
  }
}

/**
 * One message as a map from field number to its values. A field that is not in `known` stops the
 * read: it could name a file, or change what the known fields mean.
 */
function message(bytes: Uint8Array, what: string, known: number[]): Map<number, Value[]> {
  const found = new Map<number, Value[]>();
  for (const [field, value] of fields(bytes)) {
    if (!known.includes(field)) throw refuse(`its ${what} has field ${field}, which is not known`);
    found.set(field, [...(found.get(field) ?? []), value]);
  }
  return found;
}

const text = (value: Value | undefined) => Buffer.from(value as Uint8Array).toString();
const one = (found: Map<number, Value[]>, field: number) => found.get(field)?.[0];
const all = (found: Map<number, Value[]>, field: number) =>
  (found.get(field) ?? []) as Uint8Array[];

/** The record at `at`: four bytes of length, then the message. */
const record = (file: Buffer, at: bigint | number) =>
  file.subarray(Number(at) + 4, Number(at) + 4 + file.readUInt32LE(Number(at)));

/**
 * The fields this reader knows, by Lance's `table.proto`. Left out on purpose, so that a table
 * using them is refused: files kept outside the folder (base paths and ids), overlay files, a file
 * list kept outside the manifest, and a deletion file inline or under another path.
 */
const MANIFEST = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 19, 20, 21, 23, 24];
const FRAGMENT = [1, 2, 3, 4, 5, 7, 9];
const DATA_FILE = [1, 2, 3, 4, 5, 6, 8];
const DELETION_FILE = [1, 2, 3, 4];
const INDEX = [1, 2, 3, 4, 5, 6, 7, 8, 10];

/** Physical rows include those hidden by the deletion file. */
export interface Fragment {
  id: number;
  rows: number;
  deleted: number;
}

/** The version and files of a manifest, optionally collecting its source fragments. */
export function manifestFiles(
  file: Buffer,
  fragments?: Fragment[],
): { version: number; files: TableFile[] } {
  if (file.length < 16 || file.subarray(-4).toString() !== "LANC")
    throw refuse("its manifest is not a Lance manifest");
  const manifest = message(
    record(file, file.readBigUInt64LE(file.length - 16)),
    "manifest",
    MANIFEST,
  );
  // What a reader and what a writer of the table must know.
  for (const flags of [one(manifest, 9), one(manifest, 10)])
    if (((flags as bigint | undefined) ?? 0n) & ~KNOWN_FLAGS)
      throw refuse("its manifest sets a feature flag that is not known");
  const files: TableFile[] = [];
  for (const bytes of all(manifest, 2)) {
    const fragment = message(bytes, "fragment", FRAGMENT);
    const deletion = all(fragment, 3)[0];
    fragments?.push({
      id: Number(one(fragment, 1) ?? 0),
      rows: Number(one(fragment, 4) ?? 0),
      // For older files with no count, the physical length bounds the live rows.
      deleted: deletion
        ? Number(one(message(deletion, "deletion file", DELETION_FILE), 4) ?? Infinity)
        : 0,
    });
    for (const item of all(fragment, 2)) {
      const data = message(item, "data file", DATA_FILE);
      const size = Number(one(data, 6) ?? 0);
      files.push({ path: `data/${text(one(data, 1))}`, ...(size && { size }) });
    }
    for (const item of all(fragment, 3)) {
      const deletion = message(item, "deletion file", DELETION_FILE);
      const name = `${one(fragment, 1) ?? 0}-${one(deletion, 2) ?? 0}-${one(deletion, 3) ?? 0}`;
      files.push({ path: `_deletions/${name}.${one(deletion, 1) === 1n ? "bin" : "arrow"}` });
    }
  }
  const section = one(manifest, 6);
  const indexes =
    section === undefined
      ? []
      : all(message(record(file, section as bigint), "index list", [1]), 1);
  for (const bytes of indexes) {
    const index = message(bytes, "index", INDEX);
    const id = Buffer.from(one(message(all(index, 1)[0]!, "index id", [1]), 1) as Uint8Array);
    const uuid = id.toString("hex").replace(/^(.{8})(.{4})(.{4})(.{4})/, "$1-$2-$3-$4-");
    if (!index.has(10)) throw refuse(`its index ${text(one(index, 3))} does not list its files`);
    for (const item of all(index, 10)) {
      const part = message(item, "index file", [1, 2, 3]);
      files.push({
        path: `_indices/${uuid}/${text(one(part, 1))}`,
        size: Number(one(part, 2) ?? 0),
      });
    }
  }
  return { version: Number(one(manifest, 3) ?? 0), files };
}

/** LanceDB names a manifest by its version, or by the largest 64-bit number less its version. */
export const versionOf = (name: string) => {
  const n = BigInt(name.slice(0, -".manifest".length));
  return name.length === 29 ? 2n ** 64n - 1n - n : n;
};

/**
 * The names in a folder, or nothing when it is not there. A folder that cannot be listed, as with
 * too many open files, fails: taken for one that is gone, its table would be made anew.
 */
export async function namesIn(folder: string): Promise<string[] | undefined> {
  return readdir(folder).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
}

/**
 * The newest manifest file of a table folder. A folder without its first version is no table: it
 * is being made, or was left by a program that was killed while it made one.
 */
export async function newest(tableDir: string): Promise<string | undefined> {
  return newestOf((await namesIn(join(tableDir, "_versions"))) ?? []);
}

/** The newest version's file among those in a table's `_versions`. */
export function newestOf(names: string[]): string | undefined {
  const found = names.filter((name) => /^\d+\.manifest$/.test(name));
  return found.sort((a, b) => (versionOf(a) < versionOf(b) ? -1 : 1)).at(-1);
}

/**
 * Whether a file of the table in `folder` is lost: its newest version is older than `least`, or
 * names a file that is missing or not of its size. A manifest that cannot be read is not judged
 * here: opening the table says what is wrong. The caller keeps the deletion of old versions out.
 */
export async function lacksFile(folder: string, least = 0): Promise<boolean> {
  const manifest = await newest(folder);
  if (!manifest || versionOf(manifest) < BigInt(least)) return true;
  let files: TableFile[];
  try {
    files = manifestFiles(await readFile(join(folder, "_versions", manifest))).files;
  } catch {
    return false;
  }
  for (const { path, size } of files) {
    const found = await stat(join(folder, path)).catch(() => undefined);
    if (!found || (size && found.size !== size)) return true;
  }
  return false;
}
