/** Opens a store from a plain description: in memory, a local folder, or an object-store URI. */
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
  serviceAccountKey?: string;
  accountName?: string;
  accountKey?: string;
}

export interface RemoteStoreSettings {
  uri: string;
  options?: { endpoint?: string; region?: string };
  credentialsEnv?: CredentialsEnv;
}

type Env = Record<string, string | undefined>;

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
  gs: [{ field: "serviceAccountKey", key: "google_service_account_key" }],
  az: [
    { field: "accountName", key: "azure_storage_account_name" },
    { field: "accountKey", key: "azure_storage_account_key" },
  ],
};

const invalid = (message: string, details: Record<string, unknown>): GroveIndexError =>
  new GroveIndexError("store_settings_invalid", message, {
    details,
    hint: "Set the variables credentialsEnv names.",
  });

/**
 * The storage options LanceDB is given: the endpoint and region, and the credentials the settings
 * name, under the keys the URI's scheme reads. A remote store is never opened without them, so the
 * object store never authenticates with credentials it finds on the machine.
 */
export function storageOptions(settings: RemoteStoreSettings, env: Env): Record<string, string> {
  const out: Record<string, string> = {};
  if (settings.options?.endpoint !== undefined) out.endpoint = settings.options.endpoint;
  if (settings.options?.region !== undefined) out.region = settings.options.region;
  const scheme = settings.uri.slice(0, settings.uri.indexOf(":"));
  const keys = CREDENTIAL_KEYS[scheme];
  const names = settings.credentialsEnv ?? {};
  if (keys === undefined) {
    throw invalid(`A ${scheme}:// store is not one that can be opened.`, { scheme });
  }
  for (const { field, key, optional } of keys) {
    const name = names[field];
    if (name === undefined) {
      if (optional) continue;
      throw invalid(
        `credentialsEnv names no ${field} variable; a ${scheme}:// store is never opened without explicit credentials.`,
        { field },
      );
    }
    const value = env[name];
    if (value === undefined || value === "") {
      throw invalid(`The store credential variable ${name} is not set in the environment.`, {
        variable: name,
      });
    }
    out[key] = value;
  }
  return out;
}

export type StoreSpec = { memory: true } | { dir: string } | (RemoteStoreSettings & { env?: Env });

export interface OpenStoreOptions {
  embedder: Embedder;
  fields: Fields;
  platform?: LanceStoreOptions["platform"];
  importLance?: LanceStoreOptions["importLance"];
}

export async function openStore(spec: StoreSpec, o: OpenStoreOptions): Promise<Store> {
  if ("memory" in spec) return new MemoryStore(o.fields);
  const lance = {
    embedder: o.embedder,
    fields: o.fields,
    platform: o.platform,
    importLance: o.importLance,
  };
  if ("dir" in spec) return LanceStore.open(spec.dir, lance);
  if (spec.uri.startsWith("file://")) return LanceStore.open(fileURLToPath(spec.uri), lance);
  return LanceStore.open(spec.uri, {
    ...lance,
    storageOptions: storageOptions(spec, spec.env ?? process.env),
    remote: true,
  });
}
