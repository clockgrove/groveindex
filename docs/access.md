# Access

Every HTTP request needs `Authorization: Bearer <key>`. A key looks like `gidx_<tenantId>_<keyId>_<secret>`. The server selects the tenant from the key. The tenant is `default`, and its id is public. An unknown tenant, an unknown key id and an incorrect secret all return the same 401 `unauthorized`. A valid key outside its permissions gets 403 `forbidden`.

## Configure keys

`gidx keys new` generates a read key by default. Use `--scope write` to allow changes, `--label` for a configuration label and `--collections photos,notes` to restrict collections. Omit the list for all collections. Each invocation returns JSON with a `secret` (the entire bearer credential) and an `entry` for the server. Save the credential privately and put only the entry in the server's `keys` array.

```sh
credential=$(gidx keys new --scope read --label search)
printf '%s' "$credential" | jq '{keys: [.entry]}' > server.json
export GROVEINDEX_API_KEY=$(printf '%s' "$credential" | jq -r .secret)
unset credential
gidx serve --config server.json --folder ~/photos
```

The server entry contains `tenantId`, `keyId`, `secretHash` (hex SHA-256 of the secret segment), `scope`, `label` and any collection or filter restrictions. The server compares digests in constant time. The remote client reads `GROVEINDEX_API_KEY` or the variable selected by `--key-env`.

Deployment scripts can generate the same JSON using the package exports. Store the two secrets separately from the configuration. `gidx signing-keys new` returns the same shape as `createSigningKeyPair()`, with a private Ed25519 PEM and a public entry. Signing entries do not authorize HTTP requests.

```ts
import { writeFile } from "node:fs/promises";
import { createKey, createSigningKeyPair } from "@clockgrove/groveindex";

const api = createKey({ scope: "read", label: "search" });
const signing = createSigningKeyPair();
const config = { keys: [api.entry], signingKeys: [signing.entry] };
await writeFile("server.json", JSON.stringify(config));
```

## Route permissions

Write includes read. Collection restrictions apply to either scope. A base filter limits either scope to the first row.

| Operations                                                                    | Minimum access         |
| ----------------------------------------------------------------------------- | ---------------------- |
| `find`, `rank`, `get`, `list`, `media` by hash                                | Read within the filter |
| `warm`, `status`, `describe`, `collections`, `capabilities`, `example-vector` | Unfiltered read        |
| `put`, `remove`, `sync`, `pending`, `held-views`, all jobs routes             | Unfiltered write       |
| `/mcp`                                                                        | Unrestricted write     |

The table covers authorization. The [HTTP server](server.md) lists the operations implemented today.

## Base filters

```sh
gidx keys new --label photos --collections photos \
  --base-filter '[{"field":"folder","op":"=","value":"lamps"}]'
```

A `baseFilter` is an array of structured filter terms. The server ANDs all its terms with the request filters. Only write access can set a document's fields. Each referenced field must remain declared with the same type. Key generation records the inferred types in `fieldTypes`. Supply explicit types when needed, for example `--field-types '{"revision":"version"}'`. Every collection must satisfy the terms independently, including in a multi-collection search or when the key names no collections. An unknown field returns `invalid_input`. A missing value fails a comparison, including `!=`.

Hidden ids, URIs and hashes behave like unknown ones. Example hashes resolve only through visible rows. Full-text scoring can still reveal aggregate term statistics across the corpus.

Use `index.get({ id })` or `gidx get <id>` to read a stored document or receive `null`. Use `index.list({ limit, offset })` or `gidx list --limit 20 --offset 0` for pages in id order. Pass the returned `nextOffset` as the next offset until absent. Pages default to 20 documents and allow 1 to 1000. Both commands accept repeatable `--where` and return stored fields without vectors.
