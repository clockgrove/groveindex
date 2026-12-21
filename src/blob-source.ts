/** A read-only, content-addressed blob source: `<root>/sha256/<64 hex>` holds the raw bytes, read through GroveStore. */
import { addAbortSignal } from "node:stream";
import type { S3Client } from "@aws-sdk/client-s3";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  type CredentialSource,
  createS3Adapter,
  isStoreError,
  openBlobStore,
  type StoreAdapter,
  type StoreError,
} from "@clockgrove/grovestore";
import { readFetch, readOptions } from "./deadline.ts";
import { GroveIndexError } from "./errors.ts";
import { type CredentialsEnv, credentialValues, settingsInvalid } from "./open-store.ts";

export interface BlobSourceSettings {
  /** A folder path, file:///root, https://host/base or s3://bucket[/prefix]. */
  uri: string;
  /** An s3:// source only: the S3-compatible endpoint (R2, MinIO, ...) and the region. */
  options?: { endpoint?: string; region?: string };
  /** An s3:// source only: the names of the variables holding its credentials. */
  credentialsEnv?: Pick<CredentialsEnv, "accessKeyId" | "secretAccessKey" | "sessionToken">;
  /** The environment credentials are read from; process.env when absent. */
  env?: Record<string, string | undefined>;
  /** Store adapters registered after GroveStore's built-ins, so one replaces the built-in of its scheme. */
  adapters?: StoreAdapter[];
  /** The fetch an https:// source reads with; the global fetch when absent. */
  fetch?: typeof fetch;
}

export type BlobRead =
  | { found: true; bytes: Uint8Array }
  | { found: false; reason: "missing" | "refused" }
  | { found: false; reason: "mismatch"; actual: string };

export interface BlobSource {
  /** The source's URI, without credentials. */
  readonly uri: string;
  /** Reads `<root>/sha256/<hex>`, verified against its hash by the store. */
  read(sha256: string): Promise<BlobRead>;
}

export const blobKey = (sha256: string): string => `sha256/${sha256}`;

const HEX = /^[0-9a-f]{64}$/;
const SUPPORTED = ["file", "https", "s3"];
const OPEN_FAULTS = new Set<string>([
  "invalid_input",
  "unknown_scheme",
  "unsupported",
  "credential_failed",
]);

function checkHash(hex: string): void {
  if (!HEX.test(hex)) {
    throw new GroveIndexError("invalid_input", "A blob hash is 64 lowercase hex characters.", {
      hint: "Pass the sha256 of the bytes as lowercase hex.",
    });
  }
}

function onlyS3Takes(settings: BlobSourceSettings): void {
  if (settings.credentialsEnv !== undefined || settings.options !== undefined) {
    throw settingsInvalid("Only an s3:// blob source takes credentialsEnv and options.", {
      uri: settings.uri,
    });
  }
}

function s3Target(settings: BlobSourceSettings): {
  url: string;
  credentialSources: CredentialSource[];
} {
  const values = credentialValues(
    "s3",
    settings.credentialsEnv,
    settings.env ?? process.env,
    "source",
  );
  const url = new URL(settings.uri);
  const { endpoint, region } = settings.options ?? {};
  if (endpoint !== undefined) url.searchParams.set("endpoint", endpoint);
  if (region !== undefined) url.searchParams.set("region", region);
  if (url.searchParams.has("endpoint") && !url.searchParams.has("forcePathStyle")) {
    url.searchParams.set("forcePathStyle", "true");
  }
  const { accessKeyId, secretAccessKey, sessionToken } = values;
  return {
    url: url.href,
    credentialSources: [
      {
        name: "environment",
        resolve: async () => ({
          kind: "key",
          id: accessKeyId as string,
          secret: secretAccessKey as string,
          ...(sessionToken !== undefined && { sessionToken }),
        }),
      },
    ],
  };
}

function openFailure(settings: BlobSourceSettings, e: StoreError): GroveIndexError {
  const details = { uri: settings.uri, kind: e.kind, ...e.details };
  if (OPEN_FAULTS.has(e.kind)) {
    return new GroveIndexError("store_settings_invalid", e.message, {
      details,
      cause: e,
    });
  }
  return new GroveIndexError("remote_failed", `The blob source could not be opened: ${e.message}`, {
    details,
    cause: e,
  });
}

function cancellableS3(): StoreAdapter {
  // GroveStore exposes the SDK transport, but not GetObject's send options.
  type Transport = S3Client["config"]["requestHandler"];
  let transport: Transport | undefined;
  return createS3Adapter({
    requestHandler: {
      async handle(...[request, options]: Parameters<Transport["handle"]>) {
        if (!transport) {
          const { S3Client } = await import("@aws-sdk/client-s3");
          transport ??= new S3Client({}).config.requestHandler;
        }
        const { signal } = readOptions();
        if (!signal) return transport.handle(request, options);
        const result = await transport.handle(request, { ...options, abortSignal: signal });
        // The SDK transport resolves at headers, before GroveStore collects the body.
        addAbortSignal(signal, result.response.body);
        return result;
      },
    },
  });
}

export async function openBlobSource(settings: BlobSourceSettings): Promise<BlobSource> {
  const scheme = /^([a-z][a-z0-9+.-]*):\/\//i.exec(settings.uri)?.[1]?.toLowerCase();
  let target: string;
  let credentialSources: CredentialSource[] = [];
  if (scheme === undefined) {
    onlyS3Takes(settings);
    target = pathToFileURL(resolve(settings.uri)).href;
  } else if (scheme === "file" || scheme === "https") {
    onlyS3Takes(settings);
    target = settings.uri;
  } else if (scheme === "s3") {
    ({ url: target, credentialSources } = s3Target(settings));
  } else {
    throw settingsInvalid(
      `A ${scheme}:// blob source cannot be opened; the supported sources are a folder path, file://, https:// and s3://.`,
      { scheme, supported: SUPPORTED },
    );
  }

  let store: Awaited<ReturnType<typeof openBlobStore>>;
  try {
    store = await openBlobStore(target, {
      adapters:
        scheme === "s3" ? [cancellableS3(), ...(settings.adapters ?? [])] : settings.adapters,
      credentialSources,
      fetch: readFetch(settings.fetch),
    });
  } catch (cause) {
    if (isStoreError(cause)) throw openFailure(settings, cause);
    throw cause;
  }

  return {
    uri: settings.uri,
    async read(hex) {
      checkHash(hex);
      try {
        return { found: true, bytes: await store.get(hex) };
      } catch (cause) {
        if (isStoreError(cause)) {
          if (cause.kind === "not_found") return { found: false, reason: "missing" };
          if (["unauthenticated", "forbidden", "expired"].includes(cause.kind)) {
            return { found: false, reason: "refused" };
          }
          if (cause.kind === "hash_mismatch") {
            return { found: false, reason: "mismatch", actual: String(cause.details.actual) };
          }
        }
        const kind = isStoreError(cause) ? cause.kind : undefined;
        const why = cause instanceof Error ? cause.message : String(cause);
        throw new GroveIndexError("remote_failed", `The blob source could not be read: ${why}`, {
          details: { uri: settings.uri, kind },
          cause,
        });
      }
    },
  };
}
