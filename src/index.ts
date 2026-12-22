export {
  createKey,
  createMetricsKey,
  createSigningKeyPair,
  type KeyEntry,
  type MetricsKeyEntry,
  type SigningKeyEntry,
} from "./keys.ts";
export * from "./contract.ts";
export type { ReadOptions } from "./deadline.ts";
export { withDevice, type Device, type Provider, type Providers } from "./device.ts";
export type { LocalIndexOptions } from "./local.ts";
export { openIndex } from "./open-index.ts";
export type { IngestJobs, LocalIndex, OpenIndexOptions } from "./open-index.ts";
export { GroveIndexClient } from "./client.ts";
export type { ClientDocument, GroveIndexClientOptions } from "./client.ts";
export { mintToken, type TokenOptions } from "./token.ts";
export type { QueryCaps } from "./query-caps.ts";
export { startServer } from "./server.ts";
export type { GroveIndexServer, ServerOptions } from "./server.ts";

export { FOLDER_FIELDS, folderSource } from "./folder.ts";
export { FEED_FIELDS, type FeedSourceOptions, feedSource } from "./feed.ts";
export { FORMAT_FIELDS, PUT_FORMATS, fetchPublicImage, fromFormat } from "./formats.ts";
export type { PutFormat } from "./formats.ts";
export { sha256Hex } from "./source.ts";
export { DEFAULT_BODY_LIMIT, READABLE_MEDIA, readPutFile } from "./push.ts";
export type {
  Anchor,
  LoadedDocument,
  ReadProblem,
  UnreadDocument,
  LoadedView,
  MediaKind,
  Source,
  SourceDocument,
  ViewKind,
} from "./source.ts";

export type { PassageModel } from "./passages.ts";
export type { Reranker } from "./rerank.ts";
export type { IndexFormat } from "./index-format.ts";
export { cosine, normalize } from "./embedder.ts";
export { inputsOf } from "./portable.ts";
export type { Embedder, EmbedderInput, JobEmbedding, JobSegment, JobStatus } from "./embedder.ts";
export type { Transcriber, TranscriptSegment } from "./transcriber.ts";
export {
  AUDIO_EXTENSIONS,
  audioWindows,
  decodeAudio,
  decodeWav,
  encodeWav,
  isWav,
  resolveFfmpeg,
} from "./audio.ts";
export { ScriptedAudioEmbedder, ScriptedEmbedder, ScriptedTranscriber } from "./scripted.ts";
export { loadSiglip2 } from "./siglip2.ts";
export { loadTextModel, loadReranker } from "./text-model.ts";
export { localTextEmbedder, type LocalTextOptions } from "./local-endpoint.ts";
export { loadClap } from "./clap.ts";
export { loadWhisper } from "./whisper.ts";
export { loadParakeet } from "./sherpa.ts";
export {
  chooseSpeech,
  chosenSpeech,
  DEFAULT_SPEECH_MODEL,
  loadSpeech,
  SPEECH_MODELS,
  speechManifests,
} from "./speech.ts";
export type { SpeechModelId } from "./speech.ts";

export { checkFields } from "./store.ts";
export type {
  BuiltFrom,
  CachedVector,
  CollectionRecord,
  EmbedderRecord,
  Fields,
  FieldType,
  FieldValue,
  FilterOp,
  FilterTerm,
  Hit,
  JobRecord,
  Provenance,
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
export { listCollections } from "./collections.ts";
export type { CollectionInfo } from "./collections.ts";
export type {
  CredentialsEnv,
  OpenStoreOptions,
  ObjectStoreSettings,
  StoreSpec,
} from "./open-store.ts";

export { GroveIndexError } from "./errors.ts";
export type { GroveIndexErrorCode } from "./errors.ts";

export { modelFolder, modelIsInstalled, setupModel } from "./setup.ts";
export type { SetupOptions } from "./setup.ts";
export { pinnedDownload } from "./download.ts";
export type { Download, PinnedDownload } from "./download.ts";
export {
  CLAP_MANIFEST,
  MODEL_MANIFEST,
  TEXT_MANIFEST,
  RERANKER_MANIFEST,
  PARAKEET_MANIFEST,
  SILERO_VAD_MANIFEST,
  WHISPER_MANIFEST,
} from "./model-manifest.ts";
export type { ModelFile, ModelManifest } from "./model-manifest.ts";

export { searchPublic, fusePublic } from "./public/search.ts";
export type { PublicQuery, PublicResult, SearchPublicOptions, FusedHit } from "./public/search.ts";
export { publicProviders } from "./public/providers.ts";
export { openverseProvider } from "./public/openverse.ts";
export type { OpenverseOptions } from "./public/openverse.ts";
export { commonsProvider } from "./public/commons.ts";
export type { CommonsOptions } from "./public/commons.ts";
export { unsplashProvider } from "./public/unsplash.ts";
export type { UnsplashOptions } from "./public/unsplash.ts";
export { pexelsProvider } from "./public/pexels.ts";
export type { PexelsOptions } from "./public/pexels.ts";
export { pixabayProvider } from "./public/pixabay.ts";
export type { PixabayOptions } from "./public/pixabay.ts";
export { savePublic } from "./public/save.ts";
export type { SavedPublic, SavePublicOptions } from "./public/save.ts";
export {
  LICENCES,
  SITE_LICENCES,
  credentialMissing,
  requireCredential,
  isLicence,
  normaliseLicence,
  PUBLIC_USER_AGENT,
  providerFetch,
  PUBLIC_MEDIA,
  mediaOf,
} from "./public/provider.ts";
export type {
  KnownLicence,
  SiteLicence,
  PublicLicence,
  PublicRules,
  PublicCandidate,
  PublicCall,
  PublicCallPurpose,
  PublicContext,
  PublicSearchRequest,
  PublicProvider,
  PublicSignal,
  PublicSignalName,
  PublicHit,
  PublicMedia,
} from "./public/provider.ts";

export {
  type Capture,
  type CaptureOptions,
  type CapturedPage,
  type Viewport,
  pageTiles,
} from "./web/capture.ts";
export { playwrightCapture, type PlaywrightCaptureOptions } from "./web/playwright.ts";
export { ScriptedCapture } from "./web/scripted-capture.ts";
export { webSource, type WebSourceOptions, WEB_FIELDS, WEB_ORIGIN } from "./web/source.ts";
export { defaultStateDir, folderStatus, indexFolder, pendingFolder } from "./surface.ts";
export type { ConversionOptions } from "./conversion.ts";
export { defaultModelsDir } from "./paths.ts";
export {
  setupWeb,
  readBrowserChoice,
  type BrowserChoice,
  type SetupWebOptions,
} from "./web/setup.ts";
export { hostedEmbedder } from "./hosted/embedder.ts";
export type {
  HostedDescriptor,
  HostedEmbedder,
  HostedOptions,
  HostedSpend,
  HostedUsage,
} from "./hosted/embedder.ts";
export type { RouteName, Retention } from "./hosted/route.ts";
export type { Units } from "./hosted/prices.ts";
export type { ListingOmission, SidecarOmission, SourceOmission } from "./source.ts";
export type { LoadHashes, SidecarFields } from "./store.ts";
export type { FetchPublicImageOptions, FromFormatOptions } from "./formats.ts";
export type { LocalEndpoint } from "./embedder.ts";
export type { BlobLimits } from "./blob-source.ts";
export type { FetchedPage, ProcessedPage } from "./web/capture.ts";
export type { FolderOptions, SurfaceOptions, SyncChoices } from "./surface.ts";
export type { Mcp, TenantOptions } from "./tenant.ts";
export type { HostedInput } from "./hosted/route.ts";
export type { PriceRow, PriceUnit } from "./hosted/prices.ts";
