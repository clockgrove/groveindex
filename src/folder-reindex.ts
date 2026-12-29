import { join } from "node:path";
import type { Index } from "./contract/index-interface.ts";
import type { ReindexAction, ReindexPlan, ReindexStatus } from "./contract/reindex.ts";
import type { Embedder } from "./embedder.ts";
import { GroveIndexError } from "./errors.ts";
import { LanceStore } from "./lance-store.ts";
import { documentsTableName } from "./lance-store/layout.ts";
import { tryLock } from "./ledger-lock.ts";
import { defaultModelsDir } from "./paths.ts";
import { CLAP_MANIFEST, MODEL_MANIFEST, TEXT_MANIFEST } from "./model-manifest.ts";
import { loadTextModel } from "./text-model.ts";
import { localPassageModel } from "./local-endpoint.ts";
import { CHARACTERS } from "./passages.ts";
import { LocalIndex } from "./local.ts";
import { Reindex } from "./reindex.ts";
import { ScriptedAudioEmbedder, ScriptedEmbedder } from "./scripted.ts";
import type { EmbedderRecord } from "./store.ts";
import {
  folderIndexOptions,
  folderOptions,
  loadEmbedder,
  installedAudioModels,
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
    // Unchanged transcripts need the same passage boundaries to reuse their cached vectors.
    ...(record.localEndpoint && { passageModel: localPassageModel }),
    ...(record.retention !== undefined && { passageModel: CHARACTERS }),
    async embedTexts() {
      throw new GroveIndexError("embedder_changed", "A changed file needs the earlier embedder.", {
        hint: "Sync the folder with the earlier options, then resume reindex.",
      });
    },
  };
}

// The queued sync asks for missing media even when a version is unchanged, and
// caches each view for both tables. Queue files need bytes, not read callbacks.
async function queuedSync(
  index: LocalIndex,
  signal?: AbortSignal,
  deferred?: Set<string>,
): Promise<Index> {
  signal?.throwIfAborted();
  const jobs = await index.jobs();
  // Stop taking work immediately, even while syncSource is polling an earlier job.
  if (signal) {
    const stop = () => void jobs.stop();
    signal.addEventListener("abort", stop, { once: true });
    if (signal.aborted) stop();
  }
  const queued: Index = Object.create(index);
  let held: Set<string> | undefined;
  queued.sync = async (request) => {
    // A full listing still removes vanished files. Keep old versions of edits
    // and omit additions until writes can use the newly selected endpoint.
    if (deferred) {
      if (!held) {
        const { stale, previous } = await index.folderChanges(request);
        held = new Set(previous.keys());
        for (const doc of stale) deferred.add(doc.id);
      }
      request = {
        ...request,
        documents: request.documents
          .filter((doc) => !deferred.has(doc.id) || held!.has(doc.id))
          .map((doc) => (deferred.has(doc.id) ? { ...doc, keep: true } : doc)),
      };
    }
    signal?.throwIfAborted();
    // Join saves left in the ledger by an interrupted sync before switching.
    return jobs.sync(request, !!signal);
  };
  queued.job = (id) => {
    signal?.throwIfAborted();
    return index.job(id);
  };
  Object.defineProperty(queued, "readsViews", { value: false });
  return queued;
}

const foregroundHooks = { calm: async () => () => {}, switched: async () => {} };

/** An unchanged document sent again after --switch can still lack media. */
export async function receiveMissing(index: Index, paths?: string[]): Promise<Index> {
  if (!(index instanceof LocalIndex) || !index.lanceStore) return index;
  const store = index.lanceStore;
  const driver = new Reindex({
    store,
    current: index.spaces,
    collection: index.collection,
    ...foregroundHooks,
  });
  if (!(await driver.receiveMissing(paths))) return index;
  store.reindex = driver;
  return paths ? index : queuedSync(index);
}

export async function reindexFolder(
  o: SurfaceOptions,
  action: ReindexAction | "cancel" | undefined,
  progress: (line: string) => void,
): Promise<(ReindexStatus | ReindexPlan) & { syncPending?: boolean }> {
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
  const models = action === "finish" || action === "cancel" ? undefined : await surfaceModels(o);
  const next = models && [models.embedder, ...models.spaces];
  const available = [...(next ?? []), new ScriptedEmbedder(), new ScriptedAudioEmbedder()];
  // Reopen installed models for any changes the final sync must write to the live table.
  if (models && action && action !== "back") {
    const needs = (id: string) =>
      records.some((r) => r.id === id) && !available.some((e) => e.id === id);
    const dir = o.models ?? defaultModelsDir();
    if (needs(MODEL_MANIFEST.id)) available.push(await loadEmbedder({ models: dir }));
    if (needs(CLAP_MANIFEST.id))
      available.push(...((await installedAudioModels(dir)).spaces ?? []));
    if (needs(TEXT_MANIFEST.id))
      available.push(await loadTextModel(dir, undefined, { later: true }));
  }
  const current = records.map((record) => active(record, available));
  const deferEdits = current.some((space) => !available.includes(space));
  const open = (spaces: Embedder[]) =>
    LocalIndex.open({
      dir,
      fields: SURFACE_FIELDS,
      collection: o.collection ?? "default",
      embedder: spaces[0]!,
      spaces: spaces.slice(1),
      ...(models?.transcriber && { transcriber: models.transcriber }),
      ...folderIndexOptions(o),
    });
  const index = await open(current);
  const store = index.lanceStore!;
  const controller = new AbortController();
  const interrupt = () => controller.abort();
  let held;
  try {
    held = action && tryLock(dir, "reindex");
    if (!(await store.counts()))
      throw new GroveIndexError("conflict", "The active table changed. Run reindex again.");
    const deferred = new Set<string>();
    const driver = new Reindex({
      store,
      current,
      collection: index.collection,
      ...(next && { next }),
      ...foregroundHooks,
      folder: {
        deferred,
        progress: (done, total) => progress(`reindex: building, ${done} of ${total} documents`),
        sync: async (switched) => {
          // Never send edits to an endpoint on the authority of its stored record.
          if (switched) progress("reindex: searches use the new table, syncing folder edits");
          const writer = switched && store.retired ? await open(next!) : index;
          try {
            if (writer !== index || !driver.building) {
              const store = writer.lanceStore!;
              const receiving = new Reindex({
                store,
                current: writer.spaces,
                collection: writer.collection,
                ...foregroundHooks,
              });
              await receiving.requestMissing();
              store.reindex = receiving;
            }
            const result = await indexFolder(
              await queuedSync(
                writer,
                controller.signal,
                !switched && deferEdits ? deferred : undefined,
              ),
              o.folder,
              folderOptions(o),
            );
            const failure = result.errors?.[0];
            if (failure) {
              const { code, message, hint } = failure.error;
              throw new GroveIndexError(code, `${failure.id}: ${message}`, hint ? { hint } : {});
            }
            controller.signal.throwIfAborted();
            return await writer.lanceStore!.documents();
          } finally {
            if (writer !== index) await writer.close();
          }
        },
      },
    });
    store.reindex = driver;
    const status = async () => (await driver.pendingFolderSync()) ?? driver.status();
    if (action && !held) {
      progress("A build is under way.");
      return await status();
    }
    if (held) process.on("SIGINT", interrupt);
    try {
      const job = held ? await driver.recoverSwitch() : undefined;
      if (action === "cancel") {
        await driver.control("cancel");
        return await status();
      }
      if (action === "finish") return await driver.finish();
      if (
        action !== "back" &&
        job &&
        !job.open &&
        job.table === store.layout.rowsName &&
        documentsTableName(current) === documentsTableName(next!) &&
        (await store.aside()).length
      ) {
        if (job.syncPending) await driver.syncSwitchedFolder();
        return await status();
      }
      if (!action) {
        const pending = await driver.pendingFolderSync();
        if (pending) return pending;
      }
      if (action !== "back" && documentsTableName(current) === documentsTableName(next!))
        throw new GroveIndexError("invalid_input", "The folder already uses these embedders.", {
          hint: "Name the next set with the embedder options.",
        });
      if (!action) return await index.reindex();
      return await driver.foreground(action, controller.signal);
    } catch (error) {
      if (controller.signal.aborted && controller.signal.reason === error) return await status();
      throw error;
    }
  } finally {
    process.off("SIGINT", interrupt);
    held?.release();
    await index.close();
  }
}
