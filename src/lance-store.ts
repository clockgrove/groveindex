/**
 * The LanceDB store, in a folder: one documents table per set of embedders (`documents-table.ts`),
 * which a save changes in one commit, and one `vectors` table caching vectors by content and
 * embedder. Other embedders mean a fresh table, rebuilt from the source. LanceDB is pinned exactly
 * and imported only after the platform check.
 *
 * Writers hold the folder's step lock. Reads never create, repair or write anything.
 */
import { loadLance } from "./native-install.ts";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { GroveIndexError } from "./errors.ts";
import { ADOPTING } from "./index-format.ts";
import { assertSupportedPlatform } from "./platform.ts";
import { checkFields } from "./store.ts";
import type { Store } from "./store.ts";
import type { LanceModules, LanceStoreOptions } from "./lance-store/layout.ts";
import { dropSession } from "./lance-store/session.ts";
import { LanceDamage } from "./lance-store/damage.ts";

export { SEGMENT, pagesOf } from "./lance-store/rows.ts";
export {
  type LanceStoreOptions,
  type Stamped,
  type TableLayout,
  documentsTableName,
  retired,
} from "./lance-store/layout.ts";
export { QUEUE_FOLDER } from "./lance-store/queue-files.ts";
export { cacheLimit, cacheLimits, setCacheLimit } from "./lance-store/session.ts";

const importLanceDefault = async (): Promise<LanceModules> => ({
  lancedb: await loadLance(),
  arrow: await import("apache-arrow"),
});

/**
 * The longest path of an index folder on Windows: a path has 259 characters there, and the longest
 * file of an index is `/<documents table>.lance/_indices/<uuid>/bitmap_page_lookup.lance`.
 */
const WINDOWS_FOLDER = 134;

export class LanceStore extends LanceDamage implements Store {
  /** The store of another folder, with the embedders and fields of this one. */
  like(dir: string): LanceStore {
    return new LanceStore(dir, this.m, this.given);
  }

  /**
   * Opens the store at `dir` without writing. On darwin-x64 it refuses with
   * `platform_unsupported` before LanceDB is imported.
   */
  static async open(dir: string, options: LanceStoreOptions): Promise<LanceStore> {
    if (existsSync(join(dir, ADOPTING)))
      throw new GroveIndexError(
        "store_settings_invalid",
        `The folder ${dir} was not taken over completely: the program that did it ended early.`,
        { hint: "Start its server again as before, or run `gidx adopt` on the folder." },
      );
    assertSupportedPlatform(options.platform);
    const { length } = resolve(dir);
    if ((options.platform ?? process).platform === "win32" && length > WINDOWS_FOLDER)
      throw new GroveIndexError(
        "store_settings_invalid",
        `The path of the index folder has ${length} characters, and Windows allows it ${WINDOWS_FOLDER}: ${resolve(dir)}`,
        {
          hint: "Keep the index in a folder with a shorter path.",
          details: { length, limit: WINDOWS_FOLDER },
        },
      );
    checkFields(options.fields);
    const m = await (options.importLance ?? importLanceDefault)();
    return new LanceStore(dir, m, options);
  }

  /**
   * Lets go of every open table: the next read opens what the folder holds then. LanceDB's caches
   * go too. They know a file by its path, and a new table has files of the old one's names, such
   * as its first versions.
   */
  reopen(): void {
    // Not closed: a read that is under way ends on the table it holds, and LanceDB refuses to
    // close a table in use. A table is freed when the last read lets go of it. The lists are new
    // ones: a read that is opening a table puts it in the list it began with.
    this.tables = new Map();
    this.stored = new WeakMap();
    this.formatRead = undefined;
    this.db = undefined;
    this.usage = undefined;
    dropSession();
  }

  /** Closes the open tables and the connection. */
  close(): void {
    this.closed = true;
    void this.copy?.close();
    clearTimeout(this.tendTimer);
    clearTimeout(this.lookTimer);
    this.open?.close();
    this.open = undefined;
    this.opened = undefined;
    this.book = undefined;
    const shown = [...this.shown.values()].map(({ t }) => t);
    this.shown.clear();
    for (const opened of [...this.tables.values(), ...shown, this.db]) {
      try {
        opened?.close();
      } catch (error) {
        // A read that failed can leave another running, and LanceDB then refuses to close what it
        // uses. That error would hide the first; the process's end closes the rest.
        if (!/while another borrow is active/.test(String(error))) throw error;
      }
    }
    this.tables.clear();
    this.db = undefined;
  }
}
