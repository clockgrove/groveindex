import { createHash } from "node:crypto";
import { fileAdapter } from "./blob-store-file.ts";
import { httpsAdapter } from "./blob-store-https.ts";

export const STORE_OPERATIONS = ["put", "get", "has", "list", "remove", "share"] as const;
export type StoreOperation = (typeof STORE_OPERATIONS)[number];

export const STORE_ERROR_KINDS = [
  "invalid_input",
  "unknown_scheme",
  "not_found",
  "hash_mismatch",
  "unauthenticated",
  "forbidden",
  "unsupported",
  "unavailable",
  "credential_failed",
] as const;
export type StoreErrorKind = (typeof STORE_ERROR_KINDS)[number];

/** Every failure of a store call is one of these. */
export class StoreError extends Error {
  readonly kind: StoreErrorKind;
  readonly details: Record<string, unknown>;

  constructor(
    kind: StoreErrorKind,
    message: string,
    options: { details?: Record<string, unknown>; cause?: unknown } = {},
  ) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = "StoreError";
    this.kind = kind;
    this.details = options.details ?? {};
  }
}

export const isStoreError = (e: unknown): e is StoreError => e instanceof StoreError;

export type OperationState = "allowed" | "denied" | "unsupported" | "unknown";
export type LearnedBy = "adapter" | "probe" | "credential";
export interface OperationReport {
  state: OperationState;
  learnedBy: LearnedBy;
}
export type CredentialKind = "bearer" | "basic" | "key";
export type AuthKind = "none" | "local" | CredentialKind;

export interface StoreDescription {
  uri: string;
  scheme: string;
  identity: string;
  auth: AuthKind;
  operations: Record<StoreOperation, OperationReport>;
}

export interface ShareOptions {
  expiresInSeconds?: number;
}

/** What callers use. */
export interface BlobStore {
  readonly uri: string;
  describe(): Promise<StoreDescription>;
  put(bytes: Uint8Array): Promise<string>;
  get(hash: string): Promise<Uint8Array>;
  has(hash: string): Promise<boolean>;
  list?(): AsyncIterable<string>;
  remove?(hash: string): Promise<boolean>;
  share?(hash: string, options?: ShareOptions): Promise<string>;
}

/** What an adapter returns from open(); the registry wraps it into a BlobStore. */
export interface StoreBackend {
  describe(): Promise<{
    identity: string;
    auth: AuthKind;
    operations?: Partial<Record<StoreOperation, OperationReport>>;
  }>;
  get(hash: string): Promise<Uint8Array>;
  has(hash: string): Promise<boolean>;
  put?(hash: string, bytes: Uint8Array): Promise<void>;
  list?(): AsyncIterable<string>;
  remove?(hash: string): Promise<boolean>;
  share?(hash: string, options: ShareOptions): Promise<string>;
}

export interface CredentialRequest {
  scheme: string;
  uri: string;
  accepts: CredentialKind[];
  operations: StoreOperation[];
}
export type CredentialAnswer =
  | {
      kind: "bearer";
      token: string;
      identity?: string;
      expiresAt?: Date;
      operations?: StoreOperation[];
    }
  | {
      kind: "basic";
      username: string;
      password: string;
      identity?: string;
      operations?: StoreOperation[];
    }
  | { kind: "key"; id: string; secret: string; identity?: string; operations?: StoreOperation[] };

export interface CredentialSource {
  readonly name: string;
  /** undefined: nothing for this request, the next source is asked. Throw a StoreError to stop. */
  resolve(request: CredentialRequest): Promise<CredentialAnswer | undefined>;
}

export interface AdapterContext {
  /** Asks the credential sources in registration order; the first answer wins. */
  credential(
    request: Omit<CredentialRequest, "scheme" | "uri">,
  ): Promise<CredentialAnswer | undefined>;
  fetch: typeof fetch;
}

export interface StoreAdapter {
  readonly scheme: string;
  open(uri: URL, context: AdapterContext): StoreBackend | Promise<StoreBackend>;
}

export interface StoreRegistryOptions {
  builtIns?: boolean;
  fetch?: typeof fetch;
}

export interface OpenBlobStoreOptions {
  adapters?: StoreAdapter[];
  credentialSources?: CredentialSource[];
  fetch?: typeof fetch;
}

const HASH = /^[0-9a-f]{64}$/;

const sha256 = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");

function checkHash(hash: unknown): string {
  if (typeof hash !== "string" || !HASH.test(hash)) {
    throw new StoreError("invalid_input", "A hash is 64 lowercase hex characters (sha256)", {
      details: { hash },
    });
  }
  return hash;
}

function wrapBackend(error: unknown): StoreError {
  if (isStoreError(error)) return error;
  const message = error instanceof Error ? error.message : String(error);
  return new StoreError("unavailable", `The store failed: ${message}`, { cause: error });
}

async function guarded<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    throw wrapBackend(error);
  }
}

const publicUri = (uri: URL): string => {
  const copy = new URL(uri.href);
  copy.username = "";
  copy.password = "";
  return copy.href;
};

// A function, not a constant: the adapter modules import this one.
const builtInAdapters = (): StoreAdapter[] => [fileAdapter, httpsAdapter];

function wrapBackendAsStore(uri: URL, backend: StoreBackend): BlobStore {
  const scheme = uri.protocol.slice(0, -1);
  const shown = publicUri(uri);

  const store: BlobStore = {
    uri: shown,
    async describe() {
      const reported = await guarded(() => backend.describe());
      const implemented: Record<StoreOperation, boolean> = {
        put: backend.put !== undefined,
        get: true,
        has: true,
        list: backend.list !== undefined,
        remove: backend.remove !== undefined,
        share: backend.share !== undefined,
      };
      const operations = {} as Record<StoreOperation, OperationReport>;
      for (const op of STORE_OPERATIONS) {
        operations[op] = !implemented[op]
          ? { state: "unsupported", learnedBy: "adapter" }
          : (reported.operations?.[op] ?? { state: "unknown", learnedBy: "adapter" });
      }
      return {
        uri: shown,
        scheme,
        identity: reported.identity,
        auth: reported.auth,
        operations,
      };
    },
    async put(bytes) {
      const put = backend.put;
      if (!put) {
        throw new StoreError("unsupported", `The ${scheme} store does not accept writes`, {
          details: { operation: "put" },
        });
      }
      if (!(bytes instanceof Uint8Array)) {
        throw new StoreError("invalid_input", "put takes a Uint8Array", {
          details: { operation: "put" },
        });
      }
      const hash = sha256(bytes);
      await guarded(() => put.call(backend, hash, bytes));
      return hash;
    },
    async get(hash) {
      checkHash(hash);
      const bytes = await guarded(() => backend.get(hash));
      const actual = sha256(bytes);
      if (actual !== hash) {
        throw new StoreError("hash_mismatch", "The bytes read do not match the requested hash", {
          details: { hash, actual },
        });
      }
      return bytes;
    },
    async has(hash) {
      checkHash(hash);
      return guarded(() => backend.has(hash));
    },
  };

  const { list, remove, share } = backend;
  if (list) {
    store.list = async function* () {
      try {
        yield* list.call(backend);
      } catch (error) {
        throw wrapBackend(error);
      }
    };
  }
  if (remove) {
    store.remove = async (hash) => {
      checkHash(hash);
      return guarded(() => remove.call(backend, hash));
    };
  }
  if (share) {
    store.share = async (hash, options = {}) => {
      checkHash(hash);
      return guarded(() => share.call(backend, hash, options));
    };
  }
  return store;
}

/** Opens stores by URI through registered adapters; credential sources are asked in registration order. */
export class StoreRegistry {
  readonly #adapters = new Map<string, StoreAdapter>();
  readonly #sources: CredentialSource[] = [];
  readonly #fetch: typeof fetch;

  constructor(options: StoreRegistryOptions = {}) {
    this.#fetch = options.fetch ?? ((input, init) => fetch(input, init));
    if (options.builtIns ?? true) {
      for (const adapter of builtInAdapters()) this.registerAdapter(adapter);
    }
  }

  registerAdapter(adapter: StoreAdapter): this {
    this.#adapters.set(adapter.scheme.toLowerCase(), adapter);
    return this;
  }

  registerCredentialSource(source: CredentialSource): this {
    this.#sources.push(source);
    return this;
  }

  schemes(): string[] {
    return [...this.#adapters.keys()].sort();
  }

  async open(uri: string): Promise<BlobStore> {
    let url: URL;
    try {
      url = new URL(uri);
    } catch (cause) {
      throw new StoreError("invalid_input", "The store URI cannot be parsed", {
        details: { uri: publicUriText(uri) },
        cause,
      });
    }
    const scheme = url.protocol.slice(0, -1).toLowerCase();
    const adapter = this.#adapters.get(scheme);
    if (!adapter) {
      const schemes = this.schemes();
      throw new StoreError(
        "unknown_scheme",
        `No store adapter serves "${scheme}"; available schemes: ${schemes.join(", ") || "none"}`,
        { details: { scheme, schemes } },
      );
    }
    const shown = publicUri(url);
    const context: AdapterContext = {
      credential: (request) => this.#credential({ ...request, scheme, uri: shown }),
      fetch: this.#fetch,
    };
    let backend: StoreBackend;
    try {
      backend = await adapter.open(url, context);
    } catch (error) {
      throw wrapBackend(error);
    }
    return wrapBackendAsStore(url, backend);
  }

  async #credential(request: CredentialRequest): Promise<CredentialAnswer | undefined> {
    for (const source of this.#sources) {
      let answer: CredentialAnswer | undefined;
      try {
        answer = await source.resolve(request);
      } catch (error) {
        if (isStoreError(error)) throw error;
        const message = error instanceof Error ? error.message : String(error);
        throw new StoreError(
          "credential_failed",
          `Credential source "${source.name}" failed: ${message}`,
          { details: { source: source.name }, cause: error },
        );
      }
      if (answer === undefined) continue;
      if (!request.accepts.includes(answer.kind)) {
        throw new StoreError(
          "credential_failed",
          `Credential source "${source.name}" answered with a ${answer.kind} credential; accepted: ${request.accepts.join(", ")}`,
          { details: { source: source.name, kind: answer.kind, accepts: request.accepts } },
        );
      }
      return answer;
    }
    return undefined;
  }
}

function publicUriText(text: string): string {
  return text.replace(/\/\/[^/@\s]*@/, "//");
}

/** Opens a store by URI with the built-in adapters plus the ones given; needs no server. */
export function openBlobStore(uri: string, options: OpenBlobStoreOptions = {}): Promise<BlobStore> {
  const registry = new StoreRegistry(options.fetch ? { fetch: options.fetch } : {});
  for (const adapter of options.adapters ?? []) registry.registerAdapter(adapter);
  for (const source of options.credentialSources ?? []) registry.registerCredentialSource(source);
  return registry.open(uri);
}
