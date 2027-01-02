/** The state of an index, as `status` reports it. */
import { LanceStore } from "../lance-store.ts";
import { checkDeadline } from "../deadline.ts";
import type { IndexStatus, StatusOptions } from "../contract/status.ts";
import { checkDrift } from "../canary.ts";
import type { IndexState } from "./state.ts";
import { readFormat } from "./ready.ts";
import { identity } from "./describe.ts";
import { isFresh } from "./freshness.ts";
import { removal } from "./upkeep.ts";
import { undeletable } from "../removal.ts";

const undeletedOf = (error: unknown) =>
  error === undefined ? undefined : { complete: false, error: undeletable(error) };

export async function readStatus(index: IndexState, options?: StatusOptions): Promise<IndexStatus> {
  const engine = await index.engine.status();
  checkDeadline();
  // A first write observed by the engine must also be visible to the format lookup.
  const format = await readFormat(index);
  checkDeadline();
  const recorded = engine.recordedEmbedder;
  const endpoint = engine.recordedEmbedders.find((r) => r.localEndpoint);
  // The decoders are the source's: it decodes, so the report describes what runs.
  const decoders = index.o.source?.decoders?.();
  const conversion = await index.o.source?.conversionStatus?.();
  checkDeadline();
  const retention: NonNullable<IndexStatus["retention"]> = [
    ...engine.recordedEmbedders.flatMap((r) =>
      r.retention === undefined
        ? []
        : [{ kind: "embedder" as const, id: r.id, retention: r.retention }],
    ),
    ...(conversion?.retention ?? []).map((r) => ({
      kind: "converter" as const,
      id: r.converter,
      retention: r.retention,
    })),
  ];
  const ledger = index.store instanceof LanceStore ? await index.store.ledger() : undefined;
  const pendingVectors = ledger?.pendingVectors(index.collection);
  const disk = await index.folderStore?.disk();
  const newerWork = await index.folderStore?.newerWork(index.collection);
  const damage = index.keptStore?.damage;
  const reindex = await index.folderStore?.reindex?.status();
  const copy =
    index.folderStore?.copy?.status() ??
    index.standby?.() ??
    (index.takingOver ? { writer: false, lacking: 0, publishing: true } : undefined);
  // A server that follows a copy lacks the ledger, which knows what is left to erase.
  const follows = index.keptStore?.follows;
  const removed = follows || index.standby ? undeletedOf(follows?.undeleted) : await removal(index);
  const backup = index.folderStore?.copy?.backups?.status();
  return {
    collection: index.collection,
    backend: "local",
    ...(index.o.mcpReranker && { reranker: index.o.mcpReranker.status }),
    ...(index.o.removeSecrets && { removeSecrets: true }),
    embedder: identity(index),
    ...(format && { format }),
    ...(endpoint?.localEndpoint && {
      localEndpoint: { ...endpoint.localEndpoint, dimension: endpoint.dimension },
    }),
    recordedEmbedder:
      recorded === null
        ? null
        : { id: recorded.id, revision: recorded.revision, dimension: recorded.dimension },
    documents: engine.files,
    ...(pendingVectors && { pendingVectors }),
    ...(removed && { removal: removed }),
    ...(disk?.low && { disk }),
    ...(copy && { copy }),
    ...(backup && { backup }),
    ...(newerWork && { newerWork }),
    ...(damage !== undefined && { damaged: { table: damage, hint: index.keptStore!.remedy } }),
    ...(reindex && reindex.state !== "none" && { reindex }),
    builtFrom: engine.builtFrom,
    fresh: index.o.source === undefined ? await isFresh(index) : engine.fresh,
    ...(engine.heardOtherwise && { heardOtherwise: engine.heardOtherwise }),
    ...(decoders !== undefined && { decoders }),
    ...(conversion !== undefined && { conversion }),
    ...(retention.length > 0 && { retention }),
    ...(options?.checkDrift === true && { drift: await checkDrift(index.store, index.spaces) }),
  };
}
