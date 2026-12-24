/** Opens a store from a plain description: in memory, a local folder, or an s3:// URI. */
import { fileURLToPath } from "node:url";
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
 * The storage options LanceDB is given: the endpoint and region, and the credentials the settings
 * name (credentialValues), under the keys the URI's scheme reads.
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
       * Where the folder keeps a copy of itself: an `s3://bucket/prefix` address. The program
       * publishes what is saved there after each answer; a removal waits for it. With
       * `savedInCopy`, for a disk that does not outlive its server, every save waits for it, a
       * search shows only what the copy holds, and the program starts by taking the copy over
       * and making the folder what the copy holds.
       */
      copy?: ObjectStoreSettings & {
        env?: Record<string, string | undefined>;
        savedInCopy?: boolean;
      };
    }
  | (ObjectStoreSettings & { env?: Record<string, string | undefined> });

const serverHttp = Symbol("serverHttp");

export function withServerHttp(spec: StoreSpec): StoreSpec {
  if (!("uri" in spec) || !spec.options?.endpoint?.startsWith("http://")) return spec;
  const server = { ...spec, [serverHttp]: true };
  return server;
}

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

/** Where a store spec lives; throws `store_settings_invalid` for one that cannot be opened. */
export function storeLocation(spec: Exclude<StoreSpec, { memory: true }>): {
  dir: string;
  storageOptions?: Record<string, string>;
  remote?: true;
} {
  if ("dir" in spec) return { dir: spec.dir };
  if (spec.uri.startsWith("file://")) return { dir: fileURLToPath(spec.uri) };
  const scheme = /^([a-z][a-z0-9+.-]*):\/\//i.exec(spec.uri)?.[1]?.toLowerCase();
  if (scheme !== "s3") {
    throw settingsInvalid(
      `A ${scheme ?? spec.uri}:// store cannot be opened; the supported stores are a folder path, file:// and s3://.`,
      { scheme, supported: ["file", "s3"] },
    );
  }
  const options = storageOptions(spec, spec.env ?? process.env);
  if (serverHttp in spec) options.allow_http = "true";
  return { dir: spec.uri, storageOptions: options, remote: true };
}

export async function openStore(spec: StoreSpec, o: OpenStoreOptions): Promise<Store> {
  if ("memory" in spec) return new MemoryStore();
  const { dir, ...place } = storeLocation(spec);
  const copied = "dir" in spec && !o.readOnly ? spec.copy : undefined;
  if (copied?.savedInCopy) await (await import("./folder-copy.ts")).takeOver(dir, copied);
  const store = await LanceStore.open(dir, {
    embedders: [o.embedder, ...(o.spaces ?? [])],
    fields: o.fields,
    platform: o.platform,
    importLance: o.importLance,
    ...(o.lockTimeoutMs !== undefined && { lockTimeoutMs: o.lockTimeoutMs }),
    ...place,
  });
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
