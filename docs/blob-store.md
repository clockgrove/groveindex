# Blob store

A blob store keeps bytes under their content hash: the key of a blob is the lowercase sha256 hex of its bytes (64 characters), so the same bytes are always the same blob and a reader can check what it got. A store is a folder or a web address. No server is needed.

The API ships as `@clockgrove/groveindex-store`, its own package with no dependencies, so an app stores and reads media by hash without installing the search engine (`groveindex`, which pulls LanceDB, Transformers.js and ONNX Runtime).

```ts
import { openBlobStore } from "@clockgrove/groveindex-store";
```

## Example

```ts
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { openBlobStore } from "@clockgrove/groveindex-store";

const root = await mkdtemp(join(tmpdir(), "blobs-"));
const store = await openBlobStore(pathToFileURL(root).href);

const hash = await store.put(new TextEncoder().encode("hello"));
console.log(await store.has(hash)); // true
console.log(new TextDecoder().decode(await store.get(hash))); // hello

const description = await store.describe();
console.log(description.identity, description.auth, description.operations.put);
// <your OS user> local { state: "allowed", learnedBy: "probe" }
```

## URIs and built-in adapters

`openBlobStore(uri)` picks the adapter by the URI's scheme. Two adapters are built in.

**`file://`** is a folder: `<root>/sha256/<hex>` holds each blob's raw bytes. It supports `put`, `get`, `has`, `list` and `remove`; `share` is unsupported. `put` writes a temporary file and renames it, and putting bytes already stored changes nothing. The identity is the OS user name, `auth` is `local`, and `describe()` probes `<root>/sha256`, or the nearest existing folder above it when it does not exist yet (read access for `get`, `has` and `list`, write access for `put` and `remove`), so a read only folder reports `put` as `denied`, and so does a root that is not a folder. A `file` URI that names no local path, such as one with a host other than `localhost`, is refused with `invalid_input`.

**`https://`** reads `<base>/sha256/<hex>`: `get` is a GET and `has` is a HEAD. It never sends a credential, so it reads only what the server gives anyone: the identity is `anonymous`, `auth` is `none`, `get` and `has` are `allowed` and every other operation is `unsupported`. A URI with a username, password, query or fragment is refused with `invalid_input`. A 404 or 410 is `not_found` (`has` answers `false`), 401 is `unauthenticated`, 403 is `forbidden`, any other status or a network failure is `unavailable`.

A scheme with no adapter is refused with `unknown_scheme`; the message and `details.schemes` name the schemes available.

## BlobStore

| Method                               | Result                                                                               | Errors                                                                                                                       |
| ------------------------------------ | ------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------- |
| `uri`                                | the URI the store was opened with, without username or password                      |                                                                                                                              |
| `describe()`                         | a `StoreDescription`                                                                 | `unavailable`                                                                                                                |
| `put(bytes)`                         | the lowercase sha256 hex of `bytes`; putting the same bytes again is harmless        | `unsupported` when the store takes no writes, `invalid_input` when `bytes` is not a `Uint8Array`, `forbidden`, `unavailable` |
| `get(hash)`                          | the bytes                                                                            | `invalid_input`, `not_found`, `hash_mismatch`, `unauthenticated`, `forbidden`, `unavailable`                                 |
| `has(hash)`                          | `true` or `false`                                                                    | `invalid_input`, `unauthenticated`, `forbidden`, `unavailable`                                                               |
| `list()`                             | an async iterable of hashes; present only when the adapter offers it                 | `forbidden`, `unavailable`                                                                                                   |
| `remove(hash)`                       | `true` when something was removed; present only when the adapter offers it           | `invalid_input`, `forbidden`, `unavailable`                                                                                  |
| `share(hash, { expiresInSeconds? })` | a URL another party can read the bytes from; present only when the adapter offers it | `invalid_input`, `forbidden`, `unavailable`                                                                                  |

A hash argument that is not 64 lowercase hex characters is `invalid_input`, before the adapter is reached. Check `store.list`, `store.remove` and `store.share` before calling them, or read `describe()`.

## Integrity

Every `get` hashes the bytes the adapter returned and compares them with the hash asked for. A difference is `hash_mismatch` (`details.hash`, `details.actual`) and nothing is returned, so a damaged file, a tampering server or a faulty adapter never hands wrong bytes to the caller.

## describe()

```ts
interface StoreDescription {
  uri: string; // without username or password
  scheme: string; // "file", "https", ...
  identity: string; // who the store acts as: "anonymous", an OS user, a credential's identity
  auth: "none" | "local" | "bearer" | "basic" | "key";
  operations: Record<"put" | "get" | "has" | "list" | "remove" | "share", { state; learnedBy }>;
}
```

`state` of an operation:

- `allowed`: the store lets this caller do it.
- `denied`: the store implements it and refuses this caller.
- `unsupported`: the store has no such operation.
- `unknown`: the store implements it but has not said whether this caller may.

`learnedBy` says how the state is known:

- `adapter`: the adapter states it from what the store is.
- `probe`: the adapter checked the store, such as the folder's permissions.
- `credential`: the credential the adapter holds tells it.

An operation the adapter does not implement is always `unsupported` by `adapter`; an implemented one the adapter did not report is `unknown` by `adapter`.

## Errors

Every failure of a store call is a `StoreError` with a `kind`, a `message`, `details` and, when there is one, a `cause`. `isStoreError(value)` tells it from other errors, and `STORE_ERROR_KINDS` lists the kinds.

| Kind                | When                                                                                                                                      |
| ------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `invalid_input`     | a URI cannot be parsed or is refused by its adapter, a hash is not 64 lowercase hex characters, or `put` is not given bytes               |
| `unknown_scheme`    | no adapter serves the URI's scheme                                                                                                        |
| `not_found`         | the store has no blob with that hash                                                                                                      |
| `hash_mismatch`     | the bytes read do not match the hash asked for                                                                                            |
| `unauthenticated`   | the store needs credentials that were not given                                                                                           |
| `forbidden`         | the store refuses this caller the operation                                                                                               |
| `unsupported`       | the store does not offer the operation                                                                                                    |
| `unavailable`       | the store could not be used or reached; any error an adapter throws that is not a `StoreError` becomes this, with the original as `cause` |
| `credential_failed` | a credential source failed or answered with something the adapter cannot use                                                              |

## StoreRegistry and openBlobStore

`openBlobStore(uri, options)` builds a registry with the built-in adapters, adds the options and opens the URI.

```ts
interface OpenBlobStoreOptions {
  adapters?: StoreAdapter[]; // registered after the built-ins
  credentialSources?: CredentialSource[]; // asked in this order
  fetch?: typeof fetch; // used by adapters for HTTP; the global fetch when absent
}
```

To open several stores with the same adapters and sources, build a `StoreRegistry`:

```ts
const registry = new StoreRegistry({ builtIns: true, fetch }); // both options are optional
registry.registerAdapter(myAdapter); // replaces an adapter of the same scheme
registry.registerCredentialSource(mySource); // asked after the ones registered before
registry.schemes(); // ["file", "https", ...] sorted
const store = await registry.open("file:///var/blobs");
```

`builtIns: false` starts with no adapters. Registering an adapter for `file` or `https` replaces the built-in one.

## Writing an adapter

An adapter serves one scheme. `open` receives the parsed URI and an `AdapterContext`, and returns a `StoreBackend`.

```ts
interface StoreAdapter {
  readonly scheme: string; // lowercase, without ":"
  open(uri: URL, context: AdapterContext): StoreBackend | Promise<StoreBackend>;
}

interface AdapterContext {
  credential(request: {
    accepts: CredentialKind[];
    operations: StoreOperation[];
  }): Promise<CredentialAnswer | undefined>;
  fetch: typeof fetch; // for HTTP, so a test can stub the transport
}

interface StoreBackend {
  describe(): Promise<{
    identity: string;
    auth: AuthKind;
    operations?: Partial<Record<StoreOperation, OperationReport>>;
  }>;
  get(hash: string): Promise<Uint8Array>; // throw not_found when absent
  has(hash: string): Promise<boolean>;
  put?(hash: string, bytes: Uint8Array): Promise<void>;
  list?(): AsyncIterable<string>;
  remove?(hash: string): Promise<boolean>;
  share?(hash: string, options: ShareOptions): Promise<string>;
}
```

The backend offers an operation by having its method: `get`, `has` and `describe` are required, the others optional. The registry does the rest, so every adapter behaves the same:

- It validates every hash before a backend method is called.
- `put` computes the sha256 of the bytes and passes it to `backend.put(hash, bytes)`; the adapter stores the bytes under that hash.
- `get` checks the returned bytes against the hash (see Integrity).
- A backend without `put` makes `put` fail with `unsupported`.
- Anything a backend or `open` throws that is not a `StoreError` becomes `unavailable` with the original as `cause`; a `StoreError` passes through unchanged.
- `describe()` reports a method the backend lacks as `unsupported` by `adapter`, and an operation the backend has but did not report as `unknown` by `adapter`.
- `uri` and `describe().uri` have the username and password removed.

An adapter that needs a credential calls `context.credential({ accepts, operations })` and uses the answer.

## Credential sources

A credential source gives an adapter the secret it needs, so the adapter and the app never share one way of keeping secrets.

```ts
interface CredentialSource {
  readonly name: string;
  resolve(request: CredentialRequest): Promise<CredentialAnswer | undefined>;
}
```

Sources are asked in registration order, `credentialSources` first to last.

### Request

`resolve` receives a `CredentialRequest`:

- `scheme`: the store's scheme.
- `uri`: the store's URI, without credentials.
- `accepts`: the credential kinds the adapter can use, in its order of preference: `"bearer"`, `"basic"` or `"key"`.
- `operations`: the operations the adapter means to use the credential for.

### Answer

`resolve` returns one of three answers, or `undefined`:

- `{ kind: "bearer", token, identity?, expiresAt?, operations? }`
- `{ kind: "basic", username, password, identity?, operations? }`
- `{ kind: "key", id, secret, identity?, operations? }`

`identity` is who the credential acts as, `operations` which operations it permits, and `expiresAt` (a `Date`, bearer only) when it stops working.

`undefined` means this source has nothing for the request and the next source is asked. The first answer wins, and the adapter gets `undefined` when no source answers. An answer whose `kind` is not in `accepts` is a `credential_failed` error.

### Errors

To stop the search with an error, throw a `StoreError` of kind `unauthenticated`, `forbidden` or `credential_failed`; it reaches the caller unchanged. Any other thrown value becomes `credential_failed` naming the source, with the thrown value as `cause`. What no answer means is the adapter's decision: the built-in `https` adapter asks for none and sends none, while another adapter may fail with `unauthenticated`.

## Proving an adapter

`runStoreSuite` runs the conformance checks against an adapter and reports each one. It needs no test framework. `withStoreFaults` wraps an adapter so a chosen call fails with a chosen error kind, to prove that the adapter's callers see it.

```ts
interface StoreSuiteOptions {
  adapter: StoreAdapter;
  uri: string; // a store the suite may write to, when the adapter allows writes
  place?: (hash: string, bytes: Uint8Array) => Promise<void>; // writes raw bytes under a hash, bypassing the store
  credentialSources?: CredentialSource[];
  fetch?: typeof fetch;
}

interface StoreSuiteReport {
  passed: boolean;
  checks: { name: string; status: "passed" | "failed" | "skipped"; error?: string }[];
}
```

`place` is needed for a read only store, which the suite cannot write to, and to plant wrong bytes so the suite can see `hash_mismatch` raised. A check that needs something the store lacks is `skipped`.

`withStoreFaults(adapter, inject)` calls `inject({ operation, hash? })` before each call (`operation` is `open`, `describe`, `put`, `get`, `has`, `list`, `remove` or `share`). When it returns an error kind, the call throws that `StoreError`; for `hash_mismatch` on `get` it returns altered bytes instead, so the store's own hash check raises it.

```ts
import assert from "node:assert/strict";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import {
  fileAdapter,
  openBlobStore,
  runStoreSuite,
  withStoreFaults,
} from "@clockgrove/groveindex-store";

test("the adapter passes the store suite", async () => {
  const root = await mkdtemp(join(tmpdir(), "blobs-"));
  const report = await runStoreSuite({
    adapter: fileAdapter,
    uri: pathToFileURL(root).href,
    place: async (hash, bytes) => {
      await mkdir(join(root, "sha256"), { recursive: true });
      await writeFile(join(root, "sha256", hash), bytes);
    },
  });
  const failed = report.checks.filter((check) => check.status === "failed");
  assert.deepEqual(failed, []);
  assert.equal(report.passed, true);
});

test("a caller sees an injected fault", async () => {
  const root = await mkdtemp(join(tmpdir(), "blobs-"));
  const adapter = withStoreFaults(fileAdapter, (call) =>
    call.operation === "put" ? "unavailable" : undefined,
  );
  const store = await openBlobStore(pathToFileURL(root).href, { adapters: [adapter] });
  await assert.rejects(store.put(new Uint8Array([1])), { kind: "unavailable" });
});
```

## Versioning

The store API is the public API of `@clockgrove/groveindex-store` and follows that package's semver `version`, which is always the same as `groveindex`'s: both are released together, the store package first (see [releasing](releasing.md)). While the version is 0.x, a minor release may break it and a patch release does not. Version 1.0 fixes it.

`groveindex` depends on the store package at the same version and does not re-export the store API; import it from `@clockgrove/groveindex-store`. The server's blob source (`--blob-source`, `openBlobSource`) stays in `groveindex`.

The store package is published as `pnpm pack` builds it, run in `packages/groveindex-store`: `prepack` runs `tsc -p tsconfig.build.json`, which turns `src/` to JavaScript and type declarations in `dist/`, and the published `exports` point there, because Node does not run TypeScript from `node_modules`. Inside the checkout, `exports` points to `src/` and needs no build.
