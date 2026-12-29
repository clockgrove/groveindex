import { SecretRemoval } from "../remove-secrets.ts";
/** The state an index's operations share. */
import type { BlobSource } from "../blob-source.ts";
import { checkDeadline } from "../deadline.ts";
import { resolve } from "node:path";
import { type Embedder, passageModelOf } from "../embedder.ts";
import { GroveIndexError } from "../errors.ts";
import type { SearchIndex } from "../find.ts";
import { LanceStore } from "../lance-store.ts";
import type { FolderSaves } from "../step.ts";
import type { StoreSpec } from "../open-store.ts";
import type { Source, SourceDocument } from "../source.ts";
import type { EraseOptions, Store } from "../store.ts";
import type { LocalOptions } from "./options.ts";

export const isStore = (s: StoreSpec | Store): s is Store =>
  typeof (s as Store).query === "function" && typeof (s as Store).sources === "function";

export const invalid = (message: string, details?: Record<string, unknown>): GroveIndexError =>
  new GroveIndexError("invalid_input", message, details === undefined ? {} : { details });

/** What the operations of an index share. */
export class IndexState {
  readonly collection: string;
  readonly o: LocalOptions;
  readonly store: Store;
  readonly root: string | Store;
  readonly spaces: Embedder[];
  engine!: SearchIndex;
  listed = new Map<string, SourceDocument>();

  constructor(o: LocalOptions, store: Store) {
    if (o.removeSecrets && o.source?.withSecretRemoval)
      o = { ...o, source: o.source.withSecretRemoval(new SecretRemoval()) };
    this.o = o;
    this.collection = o.collection ?? "default";
    this.store = store;
    const spec = o.store ?? { dir: o.dir };
    if (isStore(spec) || "memory" in spec) this.root = store;
    else this.root = resolve(spec.dir);
    this.spaces = [o.embedder, ...(o.spaces ?? [])];
    const source = o.source;
    const wrapped: Source = {
      ...(source?.origin !== undefined && { origin: source.origin }),
      list: async () => {
        if (source === undefined) return [];
        const docs = await source.list();
        checkDeadline();
        this.listed = new Map(docs.map((d) => [d.id, d]));
        const secrets = o.removeSecrets ? new SecretRemoval() : undefined;
        return docs.map((d) => ({ ...(secrets?.listed(d) ?? d), path: d.id }));
      },
      load: async (doc) => {
        checkDeadline();
        const original = this.listed.get(doc.id);
        if (source === undefined || original === undefined) {
          throw invalid(`The source did not list "${doc.id}".`, { id: doc.id });
        }
        const loaded = await source.load(original, this.passageModel);
        if (!o.removeSecrets) return loaded;
        const secrets = new SecretRemoval();
        return { ...loaded, views: loaded.views.map((v) => secrets.view(v)) };
      },
      ...(source?.head && { head: () => source.head!() }),
      ...(source?.changedSince && { changedSince: (c: string) => source.changedSince!(c) }),
      ...(source?.clean && { clean: () => source.clean!() }),
    };
    this.wrapped = wrapped;
  }
  readonly wrapped: Source;

  /** Set while the folder takes the copy over, which its status shows as publishing. */
  takingOver = false;
  /** What the status says of the copy on a server that stands by to take it over. */
  standby?: () => NonNullable<import("../contract/status.ts").IndexStatus["copy"]>;

  opened?: Promise<FolderSaves>;

  /** Where its jobs read a document given by hash. */
  blobs?: BlobSource | undefined;

  /** What a folder's write under the step lock left to erase once the lock is released. */
  tidyNext?: EraseOptions;

  get passageModel() {
    return passageModelOf(this.spaces);
  }

  /** The store when the index is kept in a folder, where every save goes through the ledger. */
  get folderStore(): LanceStore | undefined {
    const { store } = this;
    return store instanceof LanceStore && !this.o.readOnly ? store : undefined;
  }

  /** The store whose files this program looks after: also that of a server that follows a copy. */
  get keptStore(): LanceStore | undefined {
    const { store } = this;
    return this.folderStore ?? (store instanceof LanceStore && store.follows ? store : undefined);
  }

  get language(): string | undefined {
    return this.o.language?.trim();
  }

  listening() {
    return {
      ...(this.o.transcriber && { transcriber: this.o.transcriber }),
      ...(this.language !== undefined && { language: this.language }),
    };
  }
}
