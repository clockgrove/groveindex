/** What names the tables of a folder and says which columns they have. */
import type * as Arrow from "apache-arrow";
import type * as Lance from "@lancedb/lancedb";
import { GroveIndexError } from "../errors.ts";
import { sha256Hex } from "../source.ts";
import { checkFields, VECTOR_COLUMN_PREFIX } from "../store.ts";
import type { Fields } from "../store.ts";

export interface LanceModules {
  lancedb: typeof Lance;
  arrow: typeof Arrow;
}

export interface LanceStoreOptions {
  /** The embedders whose vectors the rows table holds, one column each; the first is the image and text space. */
  embedders: { id: string; revision: string; dimension: number }[];
  /** The collection's field declaration; one column each. */
  fields: Fields;
  /** For tests: the platform to check instead of this process's. */
  platform?: { platform: string; arch: string };
  /** For tests: how LanceDB is imported. */
  importLance?: () => Promise<LanceModules>;
  /** How long a write waits for another program's step, in milliseconds; 60,000 when absent. */
  lockTimeoutMs?: number;
  /** The most bytes that the folder may take; as many as its disk has room for when absent. */
  diskLimit?: number;
  /** For tests: the free bytes of the folder's disk. */
  freeBytes?: (dir: string) => Promise<number>;
}

/**
 * Bumped whenever the tables' columns change, so tables of another layout are never opened. Bump
 * `FOLDER_FORMAT_VERSION` with it: see `test/unit/index-layout.test.ts`.
 */
const FOLDER_LAYOUT = "6";

const safe = (s: string): string => s.toLowerCase().replace(/[^a-z0-9]+/g, "_");

/** The rows table's vector column of the space `id`: readable, and unique per id through its hash. */
export const vectorColumn = (id: string): string =>
  `${VECTOR_COLUMN_PREFIX}${safe(id)}_${sha256Hex(id).slice(0, 12)}`;

type TableKey = { id: string; revision: string };

export const DOCUMENTS = "documents_";

/**
 * A folder's documents table: `documents_<start of the id and revision>_<hash of every space and
 * the layout>`. The start is short, because Windows limits a path to 259 characters and LanceDB
 * makes long ones under the table's name.
 */
export function documentsTableName(embedders: TableKey[]): string {
  const hash = sha256Hex(
    JSON.stringify({ layout: FOLDER_LAYOUT, spaces: embedders.map((e) => [e.id, e.revision]) }),
  );
  const first = embedders[0];
  const name = safe(`${first?.id ?? ""}_${first?.revision ?? ""}`);
  return `${DOCUMENTS}${name.slice(0, 24)}_${hash.slice(0, 12)}`;
}

export type Mode = "read" | "modify" | "write";

/** One documents table: its name, its declared fields and its vector columns. */
export type TableLayout = ReturnType<typeof tableLayout>;

/** A document of the index. `stamp` names what the index holds of it. */
export interface Stamped {
  tree: string;
  path: string;
  stamp: string;
}

export function tableLayout({
  embedders,
  fields,
}: Pick<LanceStoreOptions, "embedders" | "fields">) {
  return {
    rowsName: documentsTableName(embedders),
    fields: checkFields(fields),
    spaces: embedders.map(({ id, dimension }) => ({ id, dimension, column: vectorColumn(id) })),
  };
}

/** Why a store that another took over from confirms nothing. */
export const retired = () =>
  new GroveIndexError("unavailable", "The server changed its embedders meanwhile.", {
    hint: "Send it again: what is there already is not written twice.",
  });

/** The ledger's facts of a folder: the tables it has, and the ones a reset is dropping. */
export const HAS = "has:";
export const DROPPING = "dropping:";
