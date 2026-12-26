# Access

Who may call a GroveIndex server, and how to limit what each caller reads: API keys, signed tokens for an app's users, and filters that every read must match.

| To | Use |
| --- | --- |
| Let a program search, or change, the index | An [API key](#configure-keys) with scope `read` or `write` |
| Limit a key to some collections or documents | `--collections` and a [base filter](#base-filters) |
| Give each user of an app a short-lived credential of their own | A [signed token](#signed-tokens) |
| See what a credential may call | [Route permissions](#route-permissions) |
| Let a scraper read the metrics | A [metrics credential](operations.md#metrics) |

Every HTTP request but the three [health probes](server.md#warm-up-and-health) needs `Authorization: Bearer <credential>`, with an API key or a [signed token](#signed-tokens).

- An API key looks like `gidx_<tenantId>_<keyId>_<secret>`. The server selects the tenant from the key. The tenant is `default`, and its id is public.
- An unknown tenant, an unknown key id and an incorrect secret all return the same 401 `unauthorized`.
- A valid key outside its permissions gets 403 `forbidden`.
- `/metrics` takes [its own credential](operations.md#metrics) and no other.

## Configure keys

`gidx keys new` generates a read key by default. Use `--scope write` to allow changes, `--label` for a configuration label and `--collections <name>`, once for each, to restrict collections. Omit it for all collections. Each invocation returns JSON with a `secret` (the entire bearer credential) and an `entry` for the server. Save the credential privately and put only the entry in the server's `keys` array.

```sh
credential=$(gidx keys new --scope read --label search)
printf '%s' "$credential" | jq '{keys: [.entry]}' > server.json
export GROVEINDEX_API_KEY=$(printf '%s' "$credential" | jq -r .secret)
unset credential
gidx serve --config server.json --folder ~/photos
```

The server entry contains `tenantId`, `keyId`, `secretHash` (hex SHA-256 of the secret segment), `scope`, `label` and any collection or filter restrictions. The server compares digests in constant time. The command line reads `GROVEINDEX_API_KEY` or the variable selected by `--server-key-env`.

Deployment scripts can generate the same JSON using the package exports. Store the two secrets separately from the configuration. `gidx signing-keys new` returns the same shape as `createSigningKeyPair()`, with a private Ed25519 PEM and a public entry.

```ts
import { writeFile } from "node:fs/promises";
import { createKey, createSigningKeyPair } from "@clockgrove/groveindex";

const api = createKey({ scope: "read", label: "search" });
const signing = createSigningKeyPair({ maxTokenLifetimeS: 300 });
const config = {
  keys: [api.entry],
  signingKeys: [signing.entry],
  tokenLifetimeCeilingS: 600,
};
await writeFile("server.json", JSON.stringify(config));
```

## Signed tokens

An app can give each user a short-lived read credential. Keep the private key on the app backend. The server stores only the public entry, so a copy of the server configuration cannot mint tokens.

### Configure a signer

For example, an app stores documents with two string fields of its own, `state` and `groupId`, which the server's configuration [declares](server.md#declare-fields). The signer limits all reads to published documents in the `notes` collection. Run this once on the backend in a private directory.

```sh
umask 077
pair=$(gidx signing-keys new --max-token-lifetime 300 --collections notes \
  --base-filter '[{"field":"state","op":"=","value":"published"}]')
printf '%s' "$pair" | jq -r .secret > signing.pem
printf '%s' "$pair" | jq '{keys: [], signingKeys: [.entry], tokenLifetimeCeilingS: 600,
  fields: {state: "string", groupId: "string"}}' > server.json
unset pair
```

Give the server only `server.json`, and serve that collection with `gidx serve --config server.json --collection notes`. Use `keys: []` for a token-only deployment or keep existing API entries in `keys`. Each `signingKeys` entry has a unique `keyId`, `tenantId` of `default`, scope `read`, an Ed25519 `publicKey` in SPKI PEM format and a positive `maxTokenLifetimeS`. The operator sets `tokenLifetimeCeilingS` for all signers. Neither limit has a default. A missing limit or a per-key maximum above the ceiling stops startup with `invalid_input`.

Optional restrictions are `collections`, `baseFilter` with the same field typing as [base filters](#base-filters), `expiresAt` in Unix seconds and `revoked: true`. Use `--field-types` to specify field types and `--expires-at` to set the key expiry when generating the pair.

### Mint a token offline

After authenticating a user, the app looks up their group in its own records. For a member of group `g7`, it can issue a two-minute token like this. Derive the filter on the backend and never accept it from the user.

```sh
credential=$(gidx token --private-key signing.pem --key-id "$(jq -r '.signingKeys[0].keyId' server.json)" \
  --expires-at "$(($(date +%s) + 120))" --sub u42 \
  --filter '[{"field":"groupId","op":"=","value":"g7"}]' | jq -r .token)
```

Send only the token to the user over a secure connection. Anyone holding it can use it as a bearer credential until expiry or revocation. Its claims are readable. The server ANDs the signer's `state` term, the token's `groupId` term and all request filters in each queried collection. Dropping the request filter still returns only published documents in group `g7`.

Tokens allow only `find`, `outliers`, `get`, `list`, `held-documents` and media by hash, even with no filters. A backend can omit `--filter` on a signer without a base filter for all rows in the allowed collections. Tokens never grant metadata, write, job or MCP access.

### Mint from code

`mintToken` makes the same token in any JavaScript runtime with WebCrypto, such as a Cloudflare Worker. Call it on the backend, where the private key is safe:

```ts
import { mintToken } from "@clockgrove/groveindex/client";

const token = await mintToken({
  privateKey, // the PEM text of signing.pem
  keyId,
  expiresAt: Math.floor(Date.now() / 1000) + 120,
  collections: ["notes"],
  filter: [{ field: "groupId", op: "=", value: "g7" }],
  sub: "u42",
});
```

`collections`, `filter`, `sub` and `jti` are optional.

### Format and verification

The compact JWS has three base64url segments separated by dots. The protected header has `alg: EdDSA` and `kid` equal to the signer's `keyId`. The server checks the Ed25519 signature with that registered, unexpired and unrevoked key. It rejects every other algorithm.

- `tid` must match the signer's tenant, `default`.
- `iat` and `exp` are required integer Unix seconds. `mintToken` and the CLI set `iat` at mint time. The operator's `clockSkewS` (default 60) allows a future `iat` only within that tolerance. The lifetime `exp - iat` must be positive and within both limits. The token cannot expire after its signing key.
- Optional `col` (`--collections`, repeatable) is an array naming a subset of the signer's collections. Omit it to inherit the signer's collection access.
- Optional `flt` (`--filter`) is an array of structured `find` filter terms. A `where` string fails verification.
- Optional `sub` (`--sub`) is an opaque user id and optional `jti` (`--jti`) identifies the token. The server [logs](operations.md#logs) both. They have no effect on access.

As with [base filters](#base-filters), the server infers each field's type from the filter terms unless the signer's `fieldTypes` specifies it. For example, set `--field-types '{"revision":"version"}'` when generating the signing key to compare revisions as versions even if only the token filters on `revision`. Every collection queried with the token must declare each access field with the same type across requests. A missing or mismatched declaration returns 401 `unauthorized`.

An expired token returns 401 `token_expired`. Other token verification failures return 401 `unauthorized`. A valid token used outside its permissions gets 403 `forbidden`.

### Rotate signing keys

Generate a new pair, add its public entry alongside the old one and restart the server with the updated configuration. Switch the backend to the new private key and `kid`. Once the last old token expires, remove the old entry and restart. To invalidate all outstanding tokens for a compromised key, set `revoked: true` on its entry and restart immediately.

## Route permissions

Write includes read. A `sync` with `rebuild: true` that starts other collections over as well, as after a return to earlier embedders, needs a key for all of them. Collection restrictions apply to either scope. A base filter limits either scope to the first row.

| Operations | Minimum access |
| --- | --- |
| `find`, `outliers`, `get`, `list`, `held-documents`, `media` by hash | Read within the filter |
| `warm`, `status`, `describe`, `collections`, `capabilities`, `example-vector` | Unfiltered read |
| `put`, `patch`, `remove`, `sync`, `pending`, `held-views`, a collection's [parts](server.md#media-in-parts) and jobs routes | Unfiltered write |
| `/mcp`, `/v1/jobs`, `/v1/reindex`, `/v1/snapshots` | Write with no filter and no list of collections |

`POST /v1/find` needs the permission of `find` in every collection it names. Any valid credential reads `/v1/openapi.json`. With a filtered credential, a find's answer also names the `spaces` searched, so [`findAcross`](library.md#search-across-indexes) can check them.

## Changing access

Access fields are ordinary declared fields. An unfiltered write key can set them with `put` or change them on pushed or synced documents with [`patch`](server.md#patch-and-remove) without sending media again. The same key can use `remove` to delete pushed documents. Select documents by id or by a nonempty filter, within the key's allowed collections. A filter naming an undeclared field fails with `invalid_input`.

Both operations commit before they return. For example, if a token only sees `state=published` and `patch` sets `state` to `private`, the document disappears from that token's results immediately, and from a follower's at its next read of the copy.

## Base filters

```sh
gidx keys new --label photos --collections photos \
  --base-filter '[{"field":"folder","op":"=","value":"lamps"}]'
```

A `baseFilter` is an array of structured filter terms. The server ANDs all its terms with the request filters. Only write access can set a document's fields. Each referenced field must remain declared with the same type. Key generation records the inferred types in `fieldTypes`. Supply explicit types when needed, for example `--field-types '{"revision":"version"}'`. Every collection must satisfy the terms independently, including in a multi-collection search or when the key names no collections. An unknown field returns `invalid_input`. A missing value fails a comparison, including `!=`.

Hidden ids, URIs and hashes behave like unknown ones. Example hashes resolve only through visible rows. Full-text scoring can still reveal aggregate term statistics across the corpus.

To check what a filtered credential sees, read with it: [`gidx get`](cli.md#gidx-get) answers `null` for a hidden document, and [`gidx list`](cli.md#gidx-list) pages through the visible ones, as `index.get` and `index.list` do.
