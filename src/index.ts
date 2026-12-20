export * from "./contract.ts";
export { LocalIndex } from "./local.ts";
export type { LocalIndexOptions } from "./local.ts";
export { openIndex } from "./open-index.ts";
export type { OpenIndexOptions } from "./open-index.ts";
export { RemoteIndex } from "./remote-index.ts";
export type { RemoteIndexOptions } from "./remote-index.ts";
export { startServer } from "./server.ts";
export type { GroveIndexServer, ServerOptions } from "./server.ts";

export { FOLDER_FIELDS, folderSource, resolveInside } from "./folder.ts";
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
export { blobKey, openBlobSource } from "./blob-source.ts";
export type { BlobRead, BlobSource, BlobSourceSettings } from "./blob-source.ts";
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

export {
  isStoreError,
  openBlobStore,
  STORE_ERROR_KINDS,
  STORE_OPERATIONS,
  StoreError,
  StoreRegistry,
} from "./blob-store.ts";
export type {
  AdapterContext,
  AuthKind,
  BlobStore,
  CredentialAnswer,
  CredentialKind,
  CredentialRequest,
  CredentialSource,
  LearnedBy,
  OpenBlobStoreOptions,
  OperationReport,
  OperationState,
  ShareOptions,
  StoreAdapter,
  StoreBackend,
  StoreDescription,
  StoreErrorKind,
  StoreOperation,
  StoreRegistryOptions,
} from "./blob-store.ts";
export { fileAdapter } from "./blob-store-file.ts";
export { httpsAdapter } from "./blob-store-https.ts";
export { runStoreSuite, withStoreFaults } from "./blob-store-suite.ts";
export type {
  FaultCall,
  StoreSuiteCheck,
  StoreSuiteOptions,
  StoreSuiteReport,
} from "./blob-store-suite.ts";
