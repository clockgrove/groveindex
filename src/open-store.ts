/** Opens a store from a plain description: in memory, or a local folder. */
import { privateFolder } from "./durable.ts";
import type { Embedder } from "./embedder.ts";
import { GroveIndexError } from "./errors.ts";
import { LanceStore, type LanceStoreOptions } from "./lance-store.ts";
import { MemoryStore } from "./memory-store.ts";
import type { Fields, Store } from "./store.ts";

/** The names of the environment variables that hold each credential; the values never appear here. */
export interface CredentialsEnv {
  accessKeyId?: string;
  secretAccessKey?: string;
  sessionToken?: string;
}

export interface ObjectStoreSettings {
  uri: string;
  options?: { endpoint?: string; region?: string };
  credentialsEnv?: CredentialsEnv;
}

/** Per URI scheme, each credential field and the object-store key LanceDB is handed it under. */
const CREDENTIAL_KEYS: Record<
  string,
  { field: keyof CredentialsEnv; key: string; optional?: true }[]
> = {
  s3: [
    { field: "accessKeyId", key: "aws_access_key_id" },
    { field: "secretAccessKey", key: "aws_secret_access_key" },
    { field: "sessionToken", key: "aws_session_token", optional: true },
  ],
};

/** A settings fault: a scheme that cannot be opened, or a credential field with no variable named. */
export const settingsInvalid = (
  message: string,
  details: Record<string, unknown>,
): GroveIndexError =>
  new GroveIndexError("store_settings_invalid", message, {
    details,
    hint: "Name a variable for each field in credentialsEnv, and use a supported scheme.",
  });

/**
 * The credential values a `scheme://` URI is opened with, by field, read from the variables
 * `credentialsEnv` names. A required field not named, or a named variable not set, is refused, so
 * nothing remote is ever opened with credentials it finds on the machine. `what` names the thing
 * opened in the messages ("store", "source").
 */
export function credentialValues(
  scheme: string,
  credentialsEnv: CredentialsEnv | undefined,
  env: Record<string, string | undefined>,
  what: string,
): Partial<Record<keyof CredentialsEnv, string>> {
  const keys = CREDENTIAL_KEYS[scheme];
  if (keys === undefined) {
    throw settingsInvalid(`A ${scheme}:// ${what} is not one that can be opened.`, { scheme });
  }
  const names = credentialsEnv ?? {};
  const out: Partial<Record<keyof CredentialsEnv, string>> = {};
  for (const { field, optional } of keys) {
    const name = names[field];
    if (name === undefined) {
      if (optional) continue;
      throw settingsInvalid(
        `credentialsEnv names no ${field} variable; a ${scheme}:// ${what} is never opened without explicit credentials.`,
        { field },
      );
    }
    const value = env[name];
    if (value === undefined || value === "") {
      throw new GroveIndexError(
        "credential_missing",
        `The ${what} credential variable ${name} is not set in the environment.`,
        { hint: `Set ${name} in the environment.`, details: { keyEnv: name } },
      );
    }
    out[field] = value;
  }
  return out;
}

/**
 * The storage options of a place in a bucket: the endpoint and region, and the credentials the
 * settings name (credentialValues), under the keys the URI's scheme reads.
 */
export function storageOptions(
  settings: ObjectStoreSettings,
  env: Record<string, string | undefined>,
): Record<string, string> {
  const out: Record<string, string> = {};
  if (settings.options?.endpoint !== undefined) out.endpoint = settings.options.endpoint;
  if (settings.options?.region !== undefined) out.region = settings.options.region;
  const scheme = settings.uri.slice(0, settings.uri.indexOf(":"));
  const values = credentialValues(scheme, settings.credentialsEnv, env, "store");
  for (const { field, key } of CREDENTIAL_KEYS[scheme] ?? []) {
    const value = values[field];
    if (value !== undefined) out[key] = value;
  }
  return out;
}

export type StoreSpec =
  | { memory: true }
  | {
      dir: string;
      /**
       * The most bytes the folder may take; as many as its disk has room for when absent. A save
       * that would pass it fails with `disk_full`, while searches and removals go on.
       */
      diskLimit?: number;
      /**
       * Where the folder keeps a copy of itself: an `s3://bucket/prefix` address. The program
       * publishes what is saved there after each answer; a removal waits for it. With
       * `savedInCopy`, for a disk that does not outlive its server, every save waits for it, a
       * search shows only what the copy holds, and the program starts by taking the copy over
       * and making the folder what the copy holds.
       */
      copy?: ObjectStoreSettings & {
        env?: Record<string, string | undefined>;
        savedInCopy?: boolean;
        /** @internal */
        takeOver?: import("./folder-copy.ts").CopySettings["takeOver"];
        /** @internal */
        onPublished?: import("./telemetry.ts").OnPublished;
        /**
         * Another place in a bucket, for snapshots of the index: one every `everyMs`, each kept
         * for `keepMs`, 30 days when absent.
         */
        backup?: ObjectStoreSettings & {
          env?: Record<string, string | undefined>;
          everyMs?: number;
          keepMs?: number;
        };
      };
    };

export interface OpenStoreOptions {
  /** The first vector space (image and text). */
  embedder: Embedder;
  /** Further vector spaces, after `embedder`. */
  spaces?: Embedder[];
  fields: Fields;
  /** How long a write waits for another program's on the same folder; 60,000 ms when absent. */
  lockTimeoutMs?: number;
  /** The index only reads: a folder's copy in a bucket is not published. */
  readOnly?: boolean;
  /** @internal */
  platform?: LanceStoreOptions["platform"];
  /** @internal */
  importLance?: LanceStoreOptions["importLance"];
}

export async function openStore(spec: StoreSpec, o: OpenStoreOptions): Promise<Store> {
  if ("memory" in spec) return new MemoryStore();
  const { dir, diskLimit } = spec;
  if (diskLimit !== undefined && !(Number.isSafeInteger(diskLimit) && diskLimit > 0))
    throw new GroveIndexError(
      "invalid_input",
      "The disk limit must be a positive whole number of bytes.",
      { details: { diskLimit } },
    );
  const copied = o.readOnly ? undefined : spec.copy;
  let repaired = false;
  if (copied) {
    await privateFolder(dir);
    const { takeOver, toRepair, wasRestored } = await import("./folder-copy.ts");
    if (copied.takeOver) repaired = await toRepair(dir, copied);
    else if (copied.savedInCopy || (await wasRestored(dir, copied)))
      repaired = await takeOver(dir, copied);
  }
  const store = await LanceStore.open(dir, {
    embedders: [o.embedder, ...(o.spaces ?? [])],
    fields: o.fields,
    platform: o.platform,
    importLance: o.importLance,
    ...(o.lockTimeoutMs !== undefined && { lockTimeoutMs: o.lockTimeoutMs }),
    ...(diskLimit !== undefined && { diskLimit }),
  });
  store.unproven = repaired;
  if (copied) {
    try {
      await store.publishTo(copied);
    } catch (error) {
      store.close();
      throw error;
    }
  }
  return store;
}
