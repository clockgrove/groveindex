import { join } from "node:path";
import type { Index } from "./contract/index-interface.ts";
import type { ReindexAction, ReindexPlan, ReindexStatus } from "./contract/reindex.ts";
import type { Embedder } from "./embedder.ts";
import { GroveIndexError } from "./errors.ts";
import { LanceStore } from "./lance-store.ts";
import { documentsTableName } from "./lance-store/layout.ts";
import { tryLock } from "./ledger-lock.ts";
import { LocalIndex } from "./local.ts";
import { Reindex } from "./reindex.ts";
import { ScriptedAudioEmbedder, ScriptedEmbedder } from "./scripted.ts";
import type { EmbedderRecord } from "./store.ts";
import {
  folderOptions,
  indexFolder,
  SURFACE_FIELDS,
  surfaceModels,
  type SurfaceOptions,
} from "./surface.ts";

// A record names the old layout. It never authorizes a request to a former endpoint.
function active(record: EmbedderRecord, available: Embedder[]): Embedder {
  const match = available.find((e) => e.id === record.id && e.revision === record.revision);
  if (match) return match;
  return {
    ...record,
    async embedTexts() {
      throw new GroveIndexError("embedder_changed", "A changed file needs the earlier embedder.", {
        hint: "Sync the folder with the earlier options, then resume reindex.",
      });
    },
  };
}

export async function reindexFolder(
  o: SurfaceOptions,
  action: ReindexAction | undefined,
  progress: (line: string) => void,
): Promise<ReindexStatus | ReindexPlan> {
  const dir = o.index ?? join(o.folder, ".gidx");
  const reader = await LanceStore.open(dir, { embedders: [], fields: {} });
  let records: EmbedderRecord[];
  try {
    records = await reader.embedders();
  } finally {
    reader.close();
  }
  if (!records.length)
    throw new GroveIndexError("invalid_input", "The folder has no recorded embedders.", {
      hint: "Run gidx index first.",
    });
  const models = action === "finish" ? undefined : await surfaceModels(o);
  const next = models && [models.embedder, ...models.spaces];
  const available = [...(next ?? []), new ScriptedEmbedder(), new ScriptedAudioEmbedder()];
  const current = records.map((record) => active(record, available));
  const index = await LocalIndex.open({
    dir,
    fields: SURFACE_FIELDS,
    collection: o.collection ?? "default",
    embedder: current[0]!,
    spaces: current.slice(1),
    ...(models?.transcriber && { transcriber: models.transcriber }),
    ...(o.language && { language: o.language }),
  });
  const store = index.lanceStore!;
  const controller = new AbortController();
  const interrupt = () => controller.abort();
  const held = action && tryLock(dir, "reindex");
  try {
    if (!(await store.counts()))
      throw new GroveIndexError("conflict", "The active table changed. Run reindex again.");
    const driver = new Reindex({
      store,
      current,
      collection: index.collection,
      ...(next && { next }),
      calm: async () => () => {},
      switched: async () => {},
      folder: {
        progress: (done, total) => progress(`reindex: building, ${done} of ${total} documents`),
        sync: async () => {
          // The queued sync asks for missing media even when a file's version is unchanged,
          // and caches each view for both tables. Queue files need bytes, not read callbacks.
          const jobs = await index.jobs();
          const queued: Index = Object.create(index);
          queued.sync = (request) => jobs.sync(request);
          Object.defineProperty(queued, "readsViews", { value: false });
          const result = await indexFolder(queued, o.folder, folderOptions(o));
          const error = result.errors?.[0]?.error;
          if (error) throw new GroveIndexError(error.code, error.message);
        },
      },
    });
    store.reindex = driver;
    if (action && !held) {
      progress("A build is under way.");
      return await driver.status();
    }
    if (action === "finish") return await driver.finish();
    if (documentsTableName(current) === documentsTableName(next!))
      throw new GroveIndexError("invalid_input", "The folder already uses these embedders.", {
        hint: "Name the next set with the embedder options.",
      });
    if (!action) return await index.reindex();
    process.on("SIGINT", interrupt);
    return await driver.foreground(action, controller.signal);
  } finally {
    process.off("SIGINT", interrupt);
    held?.release();
    await index.close();
  }
}
