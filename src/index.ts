export * from "./contract.ts";
export { LocalIndex, openIndex } from "./local.ts";
export type { LocalIndexOptions, OpenIndexOptions } from "./local.ts";

export { sha256Hex } from "./source.ts";
export type { LoadedDocument, Source, SourceDocument } from "./source.ts";

export { cosine, normalize } from "./embedder.ts";
export type { Embedder } from "./embedder.ts";
export { ScriptedEmbedder } from "./scripted.ts";
export { assertModelFiles, loadSiglip2 } from "./siglip2.ts";

export { checkFields } from "./store.ts";
export type {
  BuiltFrom,
  CachedVector,
  EmbedderRecord,
  Fields,
  FieldType,
  FieldValue,
  FilterOp,
  FilterTerm,
  Hit,
  Row,
  Scalar,
  Store,
  StoreQuery,
  SourceRow,
} from "./store.ts";
export { MemoryStore } from "./memory-store.ts";
export { openStore } from "./open-store.ts";
export type {
  CredentialsEnv,
  OpenStoreOptions,
  RemoteStoreSettings,
  StoreSpec,
} from "./open-store.ts";

export { GroveIndexError } from "./errors.ts";
export type { GroveIndexErrorCode } from "./errors.ts";

export { modelFolder, modelIsInstalled, setupModel } from "./setup.ts";
export type { SetupOptions } from "./setup.ts";
export { pinnedDownload } from "./download.ts";
export type { Download, PinnedDownload } from "./download.ts";
export { MODEL_MANIFEST } from "./model-manifest.ts";
export type { ModelFile, ModelManifest } from "./model-manifest.ts";

export { RRF_K } from "./find.ts";
