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
