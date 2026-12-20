/** A read-only, content-addressed blob source: `<root>/sha256/<64 hex>` holds the raw bytes. */
import { pathToFileURL } from "node:url";
import {
  type BlobStore,
  isStoreError,
  type OpenBlobStoreOptions,
  openBlobStore,
  type StoreAdapter,
  type StoreError,
} from "@clockgrove/grovestore";
import { GroveIndexError } from "./errors.ts";
import { type CredentialsEnv, credentialValues, settingsInvalid as invalid } from "./open-store.ts";

export interface BlobSourceSettings {
  /**
   * A folder path, `file:///root`, `https://host[/base]` (no credentials), or
   * `s3://bucket[/prefix]` (AWS or any S3-compatible store; `options` and `credentialsEnv` apply).
   */
  uri: string;
  options?: { endpoint?: string; region?: string };
  credentialsEnv?: CredentialsEnv;
  /** The environment credentials are read from; process.env when absent. */
  env?: Record<string, string | undefined>;
}

export type BlobRead =
  | { found: true; bytes: Uint8Array }
  | { found: false; reason: "missing" | "refused" };

export interface BlobSource {
  /** The source's URI, without credentials. */
  readonly uri: string;
  /** Reads `<root>/sha256/<hex>`; the only call a source makes, a single read. */
  read(sha256: string): Promise<BlobRead>;
}

export const blobKey = (sha256: string): string => `sha256/${sha256}`;

const HEX = /^[0-9a-f]{64}$/;
const SUPPORTED = ["file", "https", "s3"];

function checkHash(hex: string): void {
  if (!HEX.test(hex)) {
    throw new GroveIndexError("invalid_input", "A blob hash is 64 lowercase hex characters.", {
      hint: "Pass the sha256 of the bytes as lowercase hex.",
    });
  }
}

const failed = (message: string, details: Record<string, unknown>, cause?: unknown) =>
  new GroveIndexError("remote_failed", message, { details, cause });

function openFailure(e: unknown, uri: string): unknown {
  if (!isStoreError(e)) return e;
  if (e.kind === "invalid_input" || e.kind === "unsupported") {
    return new GroveIndexError("store_settings_invalid", e.message, {
      details: { uri, kind: e.kind },
      cause: e,
    });
  }
  return failed(e.message, { uri, kind: e.kind }, e);
}

function readFailure(e: StoreError, hex: string, uri: string): BlobRead {
  if (e.kind === "not_found") return { found: false, reason: "missing" };
  if (e.kind === "forbidden" || e.kind === "unauthenticated" || e.kind === "expired") {
    return { found: false, reason: "refused" };
  }
  if (e.kind === "hash_mismatch") {
    throw new GroveIndexError("hash_mismatch", e.message, {
      details: { sha256: hex, actual: e.details.actual },
      cause: e,
    });
  }
  throw failed(e.message, { uri, kind: e.kind }, e);
}

export async function openBlobSource(
  settings: BlobSourceSettings,
  o: { fetch?: typeof fetch; adapters?: StoreAdapter[] } = {},
): Promise<BlobSource> {
  const scheme = /^([a-z][a-z0-9+.-]*):\/\//i.exec(settings.uri)?.[1]?.toLowerCase();
  let storeUri = settings.uri;
  let credentialSources: OpenBlobStoreOptions["credentialSources"];

  if (scheme === undefined || scheme === "file" || scheme === "https") {
    if (settings.credentialsEnv !== undefined || settings.options !== undefined) {
      throw invalid(`A ${scheme ?? "folder"} blob source takes no credentialsEnv or options.`, {
        scheme: scheme ?? "folder",
      });
    }
    if (scheme === undefined) storeUri = pathToFileURL(settings.uri).href;
  } else if (scheme === "s3") {
    const creds = credentialValues(
      "s3",
      settings.credentialsEnv,
      settings.env ?? process.env,
      "source",
    );
    const url = new URL(settings.uri);
    if (settings.options?.endpoint !== undefined) {
      url.searchParams.set("endpoint", settings.options.endpoint);
    }
    if (settings.options?.region !== undefined) {
      url.searchParams.set("region", settings.options.region);
    }
    storeUri = url.href;
    credentialSources = [
      {
        name: "blob-source environment",
        resolve: async () => ({
          kind: "key" as const,
          id: creds.accessKeyId as string,
          secret: creds.secretAccessKey as string,
          ...(creds.sessionToken !== undefined ? { sessionToken: creds.sessionToken } : {}),
        }),
      },
    ];
  } else {
    throw invalid(
      `A ${scheme}:// blob source cannot be opened; the supported sources are a folder path, file://, https:// and s3://.`,
      { scheme, supported: SUPPORTED },
    );
  }

  let store: BlobStore;
  try {
    store = await openBlobStore(storeUri, {
      adapters: o.adapters,
      credentialSources,
      fetch: o.fetch,
    });
  } catch (e) {
    throw openFailure(e, settings.uri);
  }

  return {
    uri: settings.uri,
    async read(hex) {
      checkHash(hex);
      try {
        return { found: true, bytes: await store.get(hex) };
      } catch (e) {
        if (isStoreError(e)) return readFailure(e, hex, settings.uri);
        throw failed("The blob source could not be read.", { uri: settings.uri }, e);
      }
    },
  };
}
