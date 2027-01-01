# HTTP server

How to start a GroveIndex server and call it over HTTP: every route, its body, its answer and its limits. The [GroveIndex client](library.md#the-groveindex-client) and `gidx --server` talk to it, and any HTTP client can.

```sh
gidx serve --config server.json --folder ~/photos --port 7700

curl -s http://127.0.0.1:7700/v1/collections/default/find \
  -H "Authorization: Bearer $GROVEINDEX_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"words": "red lantern", "limit": 5}'
```

[Access](access.md) makes `server.json` and the key. [Run your own server](deploy.md) runs the published container image, and [Operations](operations.md) covers memory, disk, backups, logs and metrics.

## All routes

| Route | What it does | Credential |
| --- | --- | --- |
| `POST /v1/collections/{collection}/{operation}` | The [operations](#routes) of one collection: `find`, `put`, `patch`, `remove`, `get`, `list`, `sync` and the rest | By [operation](access.md#route-permissions) |
| `POST /v1/find` | One search over [several collections](#call-it) | Read, in each collection named |
| `GET /v1/collections` | Lists the [collections](#routes) | Unfiltered read |
| `GET /v1/capabilities` | The server's version, and whether it has a blob source | Unfiltered read |
| `GET /v1/openapi.json` | The [OpenAPI document](#the-v1-contract) of every `/v1` route | Any |
| `GET`, `PUT /v1/collections/{collection}/parts/{name}` | [Media in parts](#media-in-parts) | Unfiltered write |
| `GET /v1/jobs/{id}`, `POST /v1/jobs/{id}/{action}` | Read, pause, resume or cancel an [ingest job](#ingest-jobs) | Write, no filter, every collection |
| `GET /v1/collections/{collection}/jobs/{id}`, `POST .../jobs/{id}/{action}` | The same, for a key limited to some collections | Unfiltered write |
| `GET /v1/reindex`, `POST /v1/reindex/{action}` | [Change the embedder](operations.md#change-the-embedder) of the index | Write, no filter, every collection |
| `GET`, `POST /v1/snapshots`, `DELETE /v1/snapshots/{id}`, `POST /v1/snapshots/{id}/restore` | [Snapshots](#snapshots) | Write, no filter, every collection |
| `/mcp` | The [MCP tools](mcp.md) over Streamable HTTP | Write, no filter, every collection |
| `GET /healthz`, `GET /readyz`, `GET /writez` | [Health probes](#warm-up-and-health) | None |
| `GET /metrics` | [Metrics](operations.md#metrics) | A metrics credential |

Answers are JSON, except `media` (raw bytes), `/metrics` (OpenMetrics text) and the probes (an empty body). A failure is an [error](#errors) with a code and its HTTP status. [Versions](concepts.md#versions) says what a release can change.

The API key selects the server's single tenant, `default`. The tenant owns the store root, blob source, caches, table handles and write queue. The URL names a collection. Neither the URL nor the body selects a tenant.

## Start it

To run the published container image, see [Run your own server](deploy.md).

First [configure keys](access.md). From the command line, over a folder:

```sh
gidx serve --config server.json --folder ~/photos --port 7700
```

To serve an index kept elsewhere, name its folder with `--index`. To keep a copy of the index in S3 or R2, add [`--copy`](operations.md#a-copy-in-a-bucket). The [blob source](#read-media-by-hash) is configured separately.

```sh
gidx serve --config server.json --index /data/indexes/photos \
  --collection photos --host --body-limit 8388608
```

Here `--host` listens on all interfaces (`0.0.0.0`) and `--body-limit` sets an 8 MiB request limit. The limit must be a positive integer in bytes. The default and maximum are 268435456 bytes (256 MiB). An invalid limit fails startup with `invalid_input`.

### Declare fields

A collection the server opens declares the built-in fields, such as `title`, `folder` and `media`. Add your own with their [types](concepts.md#fields) in `server.json`, beside the keys:

```json
{
  "keys": [],
  "fields": { "state": "string", "groupId": "string", "year": "number" }
}
```

Documents can then carry them, and filters, [access filters](access.md) and `patch` can use them. A built-in field keeps its type. You can [add a field later](concepts.md#fields): change the file and restart the server. Documents have no value for it until they are put or patched. An entry the server does not know stops the start.

### From code

From code, [open a store](library.md#server-and-blob-source) or pass existing indexes:

```ts
import { startServer } from "@clockgrove/groveindex";

const server = await startServer({ keys: config.keys, indexes: [photos, notes], port: 7700 });
console.log(server.url); // http://127.0.0.1:7700
// later: await server.close();
```

| Option | Default | What it is |
| --- | --- | --- |
| `store` | unless `indexes` | The store to open. The server closes its index on shutdown. |
| `collection` | `default` | The collection to serve from `store`. |
| `fields` | none | With `store`: [fields of your own](#declare-fields) that the collection declares. |
| `indexes` | unless `store` | You close these indexes. Multiple indexes must be local collections with unique names on one store root. |
| `keys` | required | API key entries. May be empty with signing keys. |
| `signingKeys` | none | Public [signing-key entries](access.md#signed-tokens). |
| `tokenLifetimeCeilingS` | required with signing keys | Maximum lifetime any signing key may allow, in seconds. |
| `metricsKeys` | none | Entries of the credentials for [`/metrics`](operations.md#metrics). |
| `log` | stdout | Takes each [log line](operations.md#logs) in place of stdout. |
| `clockSkewS` | 60 | Tolerance for a token issued in the future, in seconds. |
| `host` | `127.0.0.1` | The address to listen on. |
| `port` | `0` (any free port) | The port. |
| `socket` | | [Local socket](#local-sockets) path or Windows named pipe. Omit `host` and `port`. |
| `showPaths` | `false` | Return file addresses and provenance paths to authorized readers. Library only. |
| `bodyLimit` | 256 MiB | The largest request body, in bytes (1 to 268435456). |
| `cacheLimit` | a quarter of memory | Bytes for the LanceDB caches, shared by every store in the process. [Memory](operations.md#memory). |
| `bodyBudget` | an eighth of memory | Bytes of request bodies held at once. Past it: 429 `quota_exceeded`. [Memory](operations.md#memory). |
| `stopTimeoutMs` | 20000 | Milliseconds the work in progress may finish once `close()` or a signal stops the server (0 to 600000). |
| `documentTimeoutMs` | 600000 | The most time, in milliseconds, the parser sandbox gets to read a file or document and cut it into passages. |
| `queryCaps` | [the defaults](#query-caps) | The most a query may ask for, and the reads in progress at once. |
| `embedder`, `spaces`, `models`, `speech`, `language`, `convertWith`, `reranker`, `rerankWith`, `embedWords` | as the [global options](cli.md#global-options) | With `store`: what the collection opens with. |
| `nextEmbedder` | none | With `store`: the embedder to [change to](operations.md#change-the-embedder). |
| `listen` | `true` | `false` opens no port: pass requests to the server's `fetch(request)`. |
| `follow`, `takeOver` | off | With a store that has a `copy`: [follow the copy](operations.md#a-copy-in-a-bucket), or be one of [two servers](operations.md#two-servers-one-that-takes-over) of the index. |
| `onWriting`, `onFollowEnd` | none | Called once a server that followed the copy writes it, and when a server that follows cannot go on and must be started again. |
| `run` | none | What is known of this server's own run, `{ restarts?, region?, location?, wantedRegion?, image?, localModels? }`. `image` names the variant (full, slim or text) and `localModels` lists the bundled model IDs, regardless of the active embedder. `status` answers it as `server`. |
| `onDamaged` | none | Called when the server found its index damaged and the copy can [repair it](operations.md#a-damaged-index): close the server and start it again. |
| `onRestored` | none | Called when the index [went back to a snapshot](#snapshots): close the server and start it again. Without it a restore is refused. |
| `blobSource` | none | A content-addressed source of media bytes ([below](#read-media-by-hash)). |
| `mcp` | none | A web-standard request handler served at `/mcp` behind the same key. |
| `mcpForIndex` | none | Builds a handler from one queued index and its private state directory. |

The server rejects mixed or unverifiable store roots with `invalid_input`. Index-backed MCP writes as HTTP requests do. MCP folder conversions and feed caches use a private temporary directory removed on shutdown.

A server without a key fails to start with `invalid_input`. There are no accounts or built-in TLS. Put the server behind your own TLS terminator before it leaves the machine, as [both templates](deploy.md) do.

## Local sockets

Run `gidx serve --config server.json --index ./index --socket ./grove.sock` or pass `socket: "./grove.sock"` to `startServer`. Leave out both host and port. The server opens no TCP port. Its URL is `http://localhost` for constructing HTTP requests. The started log line names the endpoint. Give that path to a Node client's `socketPath`.

On Linux and macOS, use a private directory owned by the server user. The socket has mode `0600`. Reserve the path and its adjacent `.lock` file for GroveIndex. The server removes the socket on close and replaces a stale socket after a crash. Leave the lock file in place. On Windows use a pipe name such as `\\.\pipe\grove`. Windows controls access through pipe permissions and removes the pipe when its handles close.

Anyone the operating system lets connect can reach the public probes. Protected requests still require the same key or token and permissions as over TCP. Use `showPaths: true` only when all readers can be trusted with the server user's paths. It changes answers for every connection to that server and grants no permissions. The CLI always hides paths.

## Audio and hosted spaces

`gidx serve` opens the index with the audio models installed by `gidx setup` and any hosted text space given with `--space`. `--space` is refused with `--server`. The [speech model](models.md#the-language-of-recordings) defaults to Nano unless setup recorded another choice. Override it with `--speech parakeet-tdt-0.6b-v3` for other European languages or `--speech whisper-large-v3-turbo` for the rest. The server embeds audio windows a client sends as 48 kHz mono WAV, as `gidx index --server` does, and embeds hosted spaces itself. A recording of any length reaches it [in parts](#media-in-parts).

A hosted space reads its key from the server's environment variable named by `keyEnv` (`--space-key-env`). `describe` shows the variable's name, never the key. A client sends only the server's API key, no vendor key.

Start `gidx serve --remove-secrets` or set `GROVEINDEX_REMOVE_SECRETS=true` to [remove known secrets](privacy.md#removing-secrets) from every incoming write and search. The server setting (`removeSecrets` with a store) defaults to off. Clients cannot override it.

Hosted embedders run only when named. A `find` sends its words to a hosted space unless the body says `embedQuery: false` or the server runs with `GROVEINDEX_EMBED_WORDS=false` (`--no-embed-words`); `mode: "keyword"` sends nothing, not even to a hosted reranker. An example picture or recording is sent only with `embedQuery: true`, otherwise it is found by its content hash among stored vectors, and `example-vector` takes the same `embedQuery` flag. The answer's `spacesLeftOut` is `[{ space, input: "words" | "example", reason }]`, with `reason` `query`, `setting`, `not_asked` or `read_only`. `pending` returns each space's `pixels` and `seconds` and its `price`, and the total, as a local index does. `status` with `checkDrift` has the server re-embed each hosted space's canary.

## Call it

Except for the three [health probes](#warm-up-and-health), every request needs `Authorization: Bearer <credential>` with an API key or [signed token](access.md#signed-tokens). A missing or invalid credential gets 401 `unauthorized`. An expired token gets 401 `token_expired`.

```sh
curl -s http://127.0.0.1:7700/v1/collections/default/find \
  -H "Authorization: Bearer $GROVEINDEX_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"words": "red lantern", "limit": 5, "deadlineMs": 500}'
```

The [library and client](library.md#find) use the same query and result. `mode` defaults to `hybrid`, which [mixes full text and vectors by score](concepts.md#how-a-search-ranks). Use `keyword` for BM25 alone with words and no `like` examples. Use `vector` for vectors alone with words, examples or both. `minScore` drops hits below the given score. A hit's `text` is the matched passage when available. Add `"include": ["documentText"]` for the full text in `documentText`, or `"passages": 3` for up to three [matching passages](concepts.md#passages) of each document, or `"context": 4000` for the [text around the matches](concepts.md#context).

By default, answers hide local paths. Where a document's `uri` is a `file:` address, a server gives its `id` as the `uri`, and it leaves out the file paths in `provenance`. Name such a document by `id`. A filter compares `uri` and `path` only with `=` and `!=` there.

The response contains `hits`, `fresh` and `indexes`. When it also has `nextCursor`, repeat the request with that value as `cursor`. Keep the query, including `limit`, and indexed data unchanged. Ranks go on from page to page, [up to 10,000 passages](concepts.md#how-a-search-ranks) in each ranking. `limit` defaults to 20 or the configured maximum if smaller.

To search several served collections in one request, send the same query to `POST /v1/find` with `collections`, a list of names:

```sh
curl -s http://127.0.0.1:7700/v1/find \
  -H "Authorization: Bearer $GROVEINDEX_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"words": "red lantern", "collections": ["photos", "notes"]}'
```

The results are ranked together, as [`findAcross`](library.md#search-across-indexes) ranks them. The credential must allow every collection named, and the collections must use the same embedders.

When `embedQuery` is omitted, set `"skipWordEmbedding": ["notes"]` to skip paid word embedding for `notes` while leaving `photos` at its default. Each name must appear in `collections`. An explicit `embedQuery` applies to every collection.

## Read deadlines

For `find`, `outliers`, `get`, `list`, `media`, `status`, `describe`, `pending`, `held-views`, `held-documents`, `example-vector` and `warm`, put the optional `deadlineMs` in the POST body. For `GET /v1/collections`, `GET /v1/capabilities` and `GET /v1/reindex`, use the query string, for example `GET /v1/collections?deadlineMs=500`.

The budget is a nonnegative integer in milliseconds. Zero expires immediately. If time runs out, the server returns HTTP 504 with code `deadline_exceeded` and no partial result.

## The v1 contract

`GET /v1/openapi.json` answers an OpenAPI 3.1 document of every `/v1` route, its request and its answer, to any valid credential. Generate a client for another language from it, or from [the copy in the repository](openapi.json). The document is made from the schemas the server checks requests against.

A request body with a key the server does not know, at any level, fails with 400 `invalid_input` naming the key. `merge` in a find body is internal to `findAcross` and outside the 1.x promise.

Within `/v1`, a request that works keeps working. An answer may gain fields, and an error may carry a code you do not know: over HTTP handle it by its status, message and hint, and through the client, which does not carry the status, by its message and hint. A set of values in an answer may gain a value: media kinds (`media`, `inputs`), `signals[].signal`, field types in `describe`, retention `kind` and error codes. An `anchor` may take a new shape. Today it is a time span, a page with an optional bbox, a section, a sheet range, a slide or a fragment, each of which may carry `attachment`, the names of an email's attachments. Accept what you do not know. The one closed set is a job's `outcome`: `running`, `paused`, `cancelled`, `committed` or `failed`.

Every answer carries the server's GroveIndex version in the `GroveIndex-Version` header. A request may carry the caller's. The server refuses one from an incompatible version with 409 `version_unsupported`, and the client refuses an answer from an incompatible server the same way. Two versions are compatible when their major versions match. A request without the header is served.

## Warm-up and health

Before sending traffic, call `POST /v1/collections/{collection}/warm` with the API key and a body such as `{"deadlineMs":30000}` for each served collection. It opens existing tables and loads the models that embed the words of a search in its spaces, then returns `{}`. It sends no paid query to a hosted embedder.

The probes require no API key. They return an empty body, except that `/readyz` names the reason with its 503.

- `GET /healthz` returns 200 while the process is up.
- `GET /readyz` returns 200 when the store root is reachable, this version can read the [index format](concepts.md#index-format), the served collections were built by the same embedders, and the models that embed the words of a search are loaded, or 503 otherwise, with an [error](#errors) body that holds only a code and a fixed sentence: `unavailable` while the index is not opened, the models are not loaded, the index cannot be read where it is kept or a [repaired index](operations.md#a-damaged-index) is still being read, else the code a search would get, such as `embedder_changed`. It never holds that error's own message, hint or details. Those go to the [log](operations.md#logs), which gets one line when a reason begins. A store without a `ready` probe counts as unreachable. A probe that answers 503 loads no model. The first that answers 200, or `server.warm()` before it, starts to load the models that embed pictures and sound. The speech model loads when it is first needed: a search by example or a save that comes before then waits for its model.
- `GET /writez` returns 200 from a server that takes saves, and 503 from one that [follows a copy or lost its own](operations.md#a-copy-in-a-bucket) to another server.

After starting the server, poll `/readyz` until it returns 200. Count all attempts and pauses against the caller's single `deadlineMs` budget. Limit each request to the remaining time. If the probe doesn't answer in time or still returns 503 when the budget expires, the caller returns `deadline_exceeded` immediately.

A server goes on with the waiting [jobs](#ingest-jobs) and the index's upkeep once it is ready or gets a request with a valid key, whichever comes first. So a server that starts beside another one on the same index, and never becomes ready, changes nothing. A server that opens its own store loads the models for words while the store opens, so an index that is downloaded from its copy does not hold them up. `gidx serve` loads the models itself, tries again until that succeeds, and prints what keeps it from being ready. From code, call `await server.warm()`, and call it again when it fails.

A server started with other embedders, to rebuild the index with them, is not ready until then and still takes requests: send a [`sync`](#sync-modes) with `rebuild: true`. To change embedders [without a gap](operations.md#change-the-embedder), name the new one as `--next-embedder`.

## Query caps

Pass positive integers in `startServer`'s `queryCaps`, for example `queryCaps: { maxLimit: 50, maxConcurrentReads: 4 }`. Each tenant has its own allowance. A dedicated server has one tenant, `default`.

| Setting | Default | Counts |
| --- | ---: | --- |
| `maxLimit` | 100 | Hits per page |
| `maxWords` | 500 | Words that a keyword search looks for in `words`, each time they are given: common ones such as "the" count only in a quoted phrase, or when there are no others. `a.b`, `a_b` and `a-b` are two words. |
| `maxLike` | 16 | Examples in `like` |
| `maxLikeBytes` | 8388608 | Total example bytes, including decoded media, UTF-8 strings and vectors |
| `maxCollections` | 8 | Collections per `find` |
| `maxFilterTerms` | 64 | Terms in `where` and `filter` together |
| `maxFilterValues` | 10000 | Values in the `in` lists of a filter |
| `maxOutlierIds` | 1000 | Ids in one `outliers` |
| `maxHeldIds` | 10000 | Ids in one `held-documents`. The client library sends more in several requests of 10000. |
| `maxConcurrentReads` | 16 | Reads in progress across the tenant's collections |

The filter caps hold for every read that takes a filter. A query over any size or count cap returns HTTP 400 (`invalid_input`). A read arriving at the concurrency cap returns HTTP 429 (`quota_exceeded`) with `error.details.retryAfterMs` in milliseconds.

## Routes

Each operation is `POST /v1/collections/{collection}/{operation}` with a JSON body. Bodies and answers are those of the [`Index` methods](library.md#index-methods).

| Operation | Body | Answer |
| --- | --- | --- |
| `find` | a `FindQuery` | `FindResult` |
| `put` | `{ documents, client?, transcriber?, job?, runId? }` | `PutResult`: written (200), or `{ job }` (202) when [queued](#ingest-jobs) |
| `patch` | `{ ids, fields }` or `{ filter, fields }` | `{ patched, queued }` |
| `remove` | `{ ids }`, `{ filter }` or `{ all: true }` | `{ removed, queued, at, job? }` |
| `get` | `{ id, where?, filter?, text? }` | Stored document or `null` |
| `list` | `{ limit?, offset?, where?, filter? }` | `{ documents, nextOffset? }` |
| `media` | `{ sha256, filter? }` | Raw bytes from the blob source |
| `outliers` | `{ ids, filter? }` | `OutliersResult` |
| `status` | `{ checkDrift? }` | `IndexStatus` |
| `warm` | `{ deadlineMs? }` | `{}` |
| `describe` | `{}` | `IndexDescription` |
| `sync` | a `SyncRequest` | `SyncResult`: written (200), or `{ job, needed? }` (202) when it [queued](#ingest-jobs) work |
| `pending` | a `SyncRequest` | `PendingResult` |
| `held-views` | `{ views, kind? }` | `{ views }` |
| `held-documents` | `{ ids, where?, filter? }` | `{ ids, queued }`: which documents are indexed, and which wait to be |
| `example-vector` | `{ example, space?, embedQuery? }` | `{ vector }` |

To learn which of your documents to send, ask [`held-documents`](library.md#which-documents-are-indexed) with their ids in place of paging `list`: it reads those documents alone. A follower that cannot take the index over does not know what waits, so its `queued` is empty: ask the writer.

`GET /v1/collections`, behind the same API key, answers `{ "collections": [...] }`: the listing of the store the served indexes live in, merged by name, limited to the permitted collection names. A served collection's entry comes from its own index, so its `documents` is what that index's `status` reports.

`GET /v1/capabilities` answers `{ "version": string, "resolvesHashes": boolean }`: the server's GroveIndex version, and whether it has a blob source. `/mcp` serves the MCP tools over Streamable HTTP when the server has an MCP handler.

An unknown collection, operation or route is 404 with `not_found`. A body that is not valid JSON, or does not match the operation's schema, is 400. A body over `bodyLimit`, or over the [body budget](operations.md#memory) when that is smaller, is 413 with `payload_too_large`, naming the smaller of the two. A caller that only reads, by a read key, a key with a base filter or a signed token, may send twice `maxLikeBytes` and 4 MiB, 20 MiB by default. A body that would take the server past its [body budget](operations.md#memory) is 429 with `quota_exceeded`, `details.retryAfterMs` and a `Retry-After` header.

Writes to an index folder (`sync`, `put`, `patch`, `remove` and the queueing of a job) start as they arrive, over HTTP and over `/mcp` alike, and the folder [orders them](concepts.md#backends-and-stores): those that arrive at the same time share a commit, each request gets its own result, and a patch, a removal or the queueing of a job does not wait while another request's document is converted or embedded. Two saves of one document, the second sent after the first was answered, end in that order. The folder's upkeep, the writes to a store that keeps no ledger, and the requests of an `mcp` handler that the server did not build over its own collection run one at a time within the tenant. Reads run alongside writes and keep checking table versions.

On SIGTERM, `gidx serve` stops accepting writes, rejects the work that waits for its turn and lets the writes in progress settle.

The first write creates the [format record](concepts.md#index-format) in the store root. The `status` response includes it as `format`, with `formatVersion` and the most recent writer's `groveIndexVersion` and `lanceVersion`. If an existing index lacks a valid record or its format is unsupported, reads and writes return HTTP 409 `index_format_unsupported`. The server leaves the index unchanged.

## Ingest jobs

A server whose store is a folder indexes in durable jobs. The request returns as soon as every document is recorded, and after a crash, a restart or a [power cut](concepts.md#what-saved-means) the job continues once the server is [ready](#warm-up-and-health). These requests make a job:

- `sync`, whenever it carries content to index or documents to remove.
- `put` with 64 documents or more, with a document given by `url`, with `job: true`, or with a `runId`.

A smaller `put` of inline documents is indexed before the response, as are `patch` and `remove`.

```sh
curl -s http://127.0.0.1:7700/v1/collections/default/put \
  -H "Authorization: Bearer $GROVEINDEX_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"documents": [{"id": "talk", "url": "https://example.com/talk.wav", "mediaType": "audio/wav"}]}'
```

The answer names the `job`. These routes need a write key with no filter and no list of collections:

| Route | What it does |
| --- | --- |
| `GET /v1/jobs/{id}` | The job's [`IngestJobStatus`](library.md#ingest-jobs) |
| `POST /v1/jobs/{id}/pause` | Stops after the documents in progress |
| `POST /v1/jobs/{id}/resume` | Continues a paused job |
| `POST /v1/jobs/{id}/cancel` | Ends the job. Documents already committed stay |

Each action answers with the new status. A key limited to some collections uses the same routes under the collection, such as `GET /v1/collections/{collection}/jobs/{id}`. An unknown job, or one of a collection the server does not serve, is 404 with `not_found`.

The jobs of several collections take turns: each commits up to 64 documents, then the next one goes on.

A queued `put` or `sync` answers status 202 with only `{ job }` (for `sync`, plus `needed` while content is still wanted); a written answer is 200. Sending the same `runId` and documents again returns the same job while its result stands; a new `runId` runs again, and fetches URLs again. `runId` is not an idempotency key. `requestId` is only the id in the request log and the `X-Request-Id` header. [Ingest jobs](library.md#ingest-jobs) in the library reference covers sources, prices, retries and order. A client behind a small request limit can send large media by `url`, or by hash with a blob source.

These routes [change the embedder](operations.md#change-the-embedder) of the whole index, and need a write key with no filter and no collections:

| Route | What it does |
| --- | --- |
| `GET /v1/reindex` | How far a build is or, while none goes on, what one takes. Spends nothing |
| `POST /v1/reindex/start` | Builds the table of the next embedder beside the one in use |
| `POST /v1/reindex/switch` | Switches with documents still missing |
| `POST /v1/reindex/back` | Goes back to the embedder from before the switch |
| `POST /v1/reindex/finish` | Drops the table that searches no longer read |

The store holds the queue and the record, in the folder's [ledger](concepts.md#the-ingest-ledger); no other database or queue service is involved. A job's status can be read for at least 30 days after it was sent. If a process dies while it works on a document, the next one goes on at once.

## Snapshots

A server started with [`--backup`](operations.md#snapshots) answers these for a write key without a filter or a list of collections:

| Request | Answer |
| --- | --- |
| `GET /v1/snapshots` | `snapshots`, the newest first, `making`, the id of one being taken, and `error` when the last try failed |
| `POST /v1/snapshots` | 202 with the `id` of the snapshot it began. The body may hold `keepDays`. While one is being taken: `conflict` |
| `DELETE /v1/snapshots/{id}` | The `id` it deleted |
| `POST /v1/snapshots/{id}/restore` | 202 with the `id` of the restore it began and its `snapshot`. `latest` is the newest. The body may hold `bringBack` |

A snapshot is in the list once it is whole.

While an index [goes back to a snapshot](operations.md#restore-a-snapshot), the list has `restoring`, the id of the restore. The server ends when it is made, and answers `unavailable` until it has started again. `copy.restored` of its status then has that id. When the restore fails, the list has the `error`, and nothing was changed. A server started from code needs `onRestored`, which is told to close it and start it again.

## Errors

An error crosses as:

```json
{ "error": { "code": "invalid_input", "message": "...", "hint": "...", "details": {} } }
```

The GroveIndex client rethrows it as the same `GroveIndexError`. [Errors](errors.md) lists each code with its HTTP status.

## Sync modes

A client syncs its documents in one of two ways.

- **The server embeds** (default). The client asks `held-views` which media hashes the server already has vectors for, and sends only the other images and audio.
- **The client embeds.** Open the client with an `embedder` (and `spaces`) that match the server's by id and revision. The client then sends vectors by space (`vectors` on each view, `textVectors` for the document's text, and `vectorsBy` naming each space's `{ id, revision }`), with fields and text, never media. The server transcribes nothing in this mode. A mismatch is `embedder_changed`.

In both modes, an unchanged document sends no content.

## Media in parts

A server whose index is kept in a folder takes the pictures, sound and video of documents in parts, so that neither side holds a long recording at once and no request grows with it. Its `describe` answers `partLimit`, the most bytes one part may have: never more than the server takes in one request. The client library and `gidx index --server` send media this way when they see it.

A part is raw bytes: the bytes of one or more views of one document, one after the other. Its name is the sha256 of those bytes, in lowercase hex.

| Request | Answer |
| --- | --- |
| `GET /v1/collections/{collection}/parts/{name}` | `{ part, bytes }` when the server holds the part, 404 `not_found` otherwise. `HEAD` works. |
| `PUT /v1/collections/{collection}/parts/{name}` | `{ part, bytes }` once the part is on the server's disk. The body is the bytes themselves. |

A view of a `sync` then gives `part`, `at` and `bytes` in place of base64: the part's name, where the view starts in it, and how long it is. One view sent as one part has `at: 0` and the part's length. Such a view gives no bytes or text itself: one that does is refused with `invalid_input`, as is one that gives `at` or `bytes` and no `part`.

- Parts need the key that may `sync` the collection. A key without it gets 403 for any name, held or not.
- A body that is not what the name says is `hash_mismatch` (HTTP 400). One over `partLimit` is `payload_too_large` (HTTP 413). A full disk is `disk_full` (HTTP 507).
- Sending a part again is safe: the server keeps one. Ask with `GET` first and an upload that was cut off goes on with the parts that are missing.
- Nothing of a document shows in a search before the `sync` that names its parts has been indexed.
- A part that no `sync` names is kept for a day, and for less when a save needs the disk's room. A part that a job names is kept with the job and deleted with it, when the job is done, cancelled or replaced or its document removed. A part that several documents name stays until none of the waiting ones names it, even once the removal of one of them is complete, so put the media of one document only in a part.
- A `sync` that names a part the server does not hold lists its document in `needed` and the part in `missing`: send the part and the `sync` again. That holds for a part an earlier job named too, once that job is done.
- The server measures media itself: the pixels and seconds of a view in a part are read from its bytes. Sound or video whose length its bytes do not say is a view that cannot be read.
- A view that ends past its part, or whose bytes differ from its `sha256`, fails its document alone.

With [`--saved-in-copy`](operations.md#a-copy-in-a-bucket), the parts a `sync` names are in the bucket before its job is answered. They go there beside other saves, which do not wait for them, and leave the bucket with the job.

When the server refuses one document of a `sync`, as too large, not valid or more than its disk has room for, the client library sends the others and lists the refused one in the answer's `errors` with the reason. `gidx index` prints it, indexes the rest, and then fails with the first one's code.

## Patch and remove

Use an unfiltered write key for the collection. Supply exactly one of `ids` (a string or array of strings) and `filter` (a nonempty array of terms, all of which must match). Only declared fields can appear in these filters. `patch` applies to pushed and synced documents. `remove` only deletes [pushed documents](library.md#put-and-remove). Both operations return the number of documents affected and commit before the response.

For example, in a collection with a declared string field `state`, to make all drafts private, send this body to `patch`:

```json
{
  "filter": [{ "field": "state", "op": "=", "value": "draft" }],
  "fields": { "state": "private" }
}
```

`patch` sets only the declared fields supplied in `fields`, without receiving media, converting or embedding. Send just the selector to `remove`, or `{ "all": true }` to remove every document of the collection, whoever added it. [Removed documents](privacy.md#removed-documents) says how to learn when every copy is gone. A server that keeps a [copy in a bucket](operations.md#a-copy-in-a-bucket) answers `remove` once the copy has the removal. If the bucket cannot be reached, it answers HTTP 202 with a `job`, whose status is `running` until the copy has it. An undeclared field in a filter or update fails with `invalid_input`.

## Put and files

The server never reads a path a request names: a document with `file` is refused. In Node, `openIndex` and the command line read a `file` on the client's side and sends its bytes. Only `/mcp` can read a file, and only under a root given with `gidx serve --config server.json --allow-root <dir>` ([MCP server](mcp.md#tools)); the REST `put` route never does.

## FFmpeg sandbox

To process audio or video with FFmpeg in HTTP or MCP requests, run the server as a non-root user on x64 or arm64 Linux. MCP over stdio needs the same on Linux, and [no sandbox on macOS and Windows](privacy.md#media-parsing). Install Bubblewrap (`bwrap`) with seccomp support and util-linux (`unshare` and `prlimit`). The host must allow unprivileged user namespaces and the creation of network, mount and PID namespaces.

The sandbox supports both pinned Linux builds (the primary needs glibc 2.28 or later, the fallback needs glibc 2.35 or later) and an FFmpeg whose shared libraries are under `/usr/lib`. The server needs no C toolchain. You can also put FFmpeg on the server's `PATH` or set `GROVEINDEX_FFMPEG` to its absolute path. MCP setup and status report `ready=true` when the baseline is installed and the server can find the FFmpeg executable. The server enforces the sandbox requirements when it launches the decoder.

If the sandbox cannot start, the FFmpeg invocation fails with `decode_failed`. The server never falls back to running FFmpeg directly. The enclosing request can still succeed. For example, when an audio preview fails to decode, the MCP `find_public` tool records the preview error and keeps the candidate in provider order.

The parent reads the input and collects the results. Each FFmpeg process gets an environment with nothing of the server's, a private temporary directory, read-only access to its input, its executable and runtime libraries, a private output directory with a size limit, and no network access. Keep secrets outside runtime library directories. The default timeout is ten minutes per invocation.

The kernel enforces a hard 2 GiB address space limit (`RLIMIT_AS`) per process. When allocations together exhaust that space, the kernel can refuse an allocation with `ENOMEM`. The seccomp filter kills the process if a single `mmap` or `mremap` request exceeds 2 GiB. How many run at once depends on the [server's memory](operations.md#memory). The parent returns `decode_failed` if the process is killed or if it recognizes an allocation error such as `ENOMEM` on standard error, even when the process exits with status zero. The kernel limit alone cannot tell the parent that a parser handled a refused allocation silently and returned success.

FFmpeg may open only files, and only as one of a fixed list of media containers, so a playlist cannot make it read others. The isolated filesystem also keeps the server's store and configuration files out of reach. See [media parsing](privacy.md#media-parsing) for the limits of this protection.

## Document conversion and OCR

HTTP, and MCP over stdio on Linux, require the same [Linux sandbox prerequisites](#ffmpeg-sandbox) for built-in document parsing. The server starts a separate non-root Node process for folder media type checks, built-in conversion estimates and built-in GroveConvert conversions, for the files of a folder and for pushed files. Local OCR runs inside the conversion process. The worker gets the input bytes, an empty environment, a private temporary directory and read-only access to its runtime and parser dependencies. Keep secrets outside those directories. The worker has no network access.

The local picture model's pictures, those of a search too, are decoded and scaled down one at a time, each in a process like it. Where no sandbox can start, the server decodes them itself.

Everything done with a pushed document's content up to its passages runs in this sandbox, under the same limits:

- **A file** has a process of its own. Its bytes are converted by GroveConvert and the result cut into passages there.
- **Texts**, sent as `markdown`, a canonical `document` or inline `bytes` with `mediaType` of `text/plain` or `text/markdown`, are read one after the other by a process that stays open between them, so that a short note does not wait for a process to start, which takes about a second. GroveConvert reads inline text bytes with the declared text converter. It reads `markdown` as Markdown. A canonical document is checked against the schema. The process also cuts the passages.
- **Texts sent at the same time** wait their turn. When one takes longer than a process takes to start, the next gets a new process. A process that has read texts ends after a minute without another.
- **A server with 8 GB of memory or more** keeps one process waiting: it starts one as soon as it can search, and a new one when a used one ends. With a local text model it holds about 0.5 GB, most of it the model's tokenizer. On a smaller server the first text after a pause waits for the start: some seconds with a local text model and few processors.
- **A text that runs past its limits** has its process stopped, and the next text gets a new one.
- **The passages** are the same as those cut in the server's process. The sandbox cuts with the index's passage model as the measure: for a local text model it binds the model's folder read-only and loads its tokenizer, hosted embedders count characters and a local endpoint counts bytes.
- **Cut in the server's process:** folder, feed and web sources, and the text of an application's own embedder whose passage model does not say what it counts. Markdown already extracted from a web page is not converted again.

A text that took over the open process could read or change the texts that come after it, until the process ends. Give people who do not trust each other a server each.

Each job has a ten-minute deadline, for reading and cutting together (`documentTimeoutMs` changes it). A document over the limit fails the put with `decode_failed`, as a file does, and the server keeps answering other requests. The kernel limits the Node process to 4 GiB of address space, which counts what Node and the parsers reserve without using it. That leaves a PDF up to about 1.7 GiB of memory. One that needs more fails alone with `decode_failed`. The same seccomp rule kills the process for a single mapping request over 2 GiB. How many files are read at once depends on the [server's memory](operations.md#memory). A synthetic `/etc/passwd` entry points the worker's home directory at its private `/tmp`, so the OCR cache stays inside the job.

The parent reads the source, manages cached results and records conversion errors. On hosts where the sandbox cannot start at all (macOS, Windows, a server running as root or a host that refuses user namespaces), the server reads and cuts `markdown`, canonical `document` and inline `bytes` declared as `text/plain` or `text/markdown` in its own process. The sandbox deadline and memory limits do not apply there. The size limit still applies to both the bytes sent and the converted text. A prefix such as `%PDF-` or `{\rtf1` stays text. Binary input declared as text is refused.

Server-side files, fetched URLs, blobs named by `sha256` and other bytes that need conversion still fail with `decode_failed` when the sandbox cannot start. A sandbox that starts and then fails or hits a limit is never retried in the server's process. A sandbox failure while estimating pages stops the forecast with `decode_failed`, even if media detection succeeded.

Only install custom converters you trust. The sandbox handles GroveConvert's media detection and ZIP checks before a custom callback runs. It also counts PDF pages for built-in hosted OCR estimates. The parent passes the bytes and prepared input details to custom estimate and conversion callbacks. These callbacks run with the parent's privileges. The parent makes the calls to hosted services. GroveConvert Vision cannot convert PDFs in server mode because its vendor callback renders PDF pages in the parent process.

## Web capture

For HTTP requests, and MCP over stdio on Linux, built-in web capture uses the [Linux sandbox prerequisites](#ffmpeg-sandbox) and the Chromium headless shell installed by `gidx setup`. The server rejects browser channels and remote browser connections. Standalone local capture still supports those choices.

The parent fetches the main document, follows redirects and keeps the cache. For each changed page it passes the response to a separate non-root process with an empty environment, private temporary storage, read-only runtime files and no network access. The sandbox renders the page at its final URL and cuts the screenshot into tiles. GroveConvert then reads the article from the rendered page in the [parsing sandbox](#ffmpeg-sandbox). External scripts, stylesheets, fonts and images cannot load, so the result can differ from a live page.

If the sandbox cannot start or the job exceeds its deadline, capture fails with `decode_failed`. The server never retries in an unrestricted browser. Only use capture implementations you trust. An application-supplied capture runs with the parent's privileges and can make its own network requests.

## Read media by hash

With a blob source, a client can send a view as its hash and media type alone, `{ view, sha256, mediaType }`, and the server reads the bytes itself. The source is read-only and content-addressed: `<root>/sha256/<64 hex>` holds the raw bytes of the media with that hash. That layout is the only contract between the source and the server. The server opens the source through [GroveStore](https://github.com/clockgrove/grovestore) (`@clockgrove/grovestore`, a dependency of GroveIndex).

```sh
gidx serve --config server.json --folder ~/photos \
  --blob-source s3://media-bucket/blobs --blob-endpoint https://s3.example.com --blob-region auto \
  --blob-credential accessKeyId=BLOB_KEY_ID --blob-credential secretAccessKey=BLOB_SECRET
```

```ts
await startServer({
  keys: config.keys,
  indexes: [photos],
  blobSource: {
    uri: "s3://media-bucket/blobs",
    options: { endpoint: "https://s3.example.com", region: "auto" },
    credentialsEnv: { accessKeyId: "BLOB_KEY_ID", secretAccessKey: "BLOB_SECRET" },
  },
});
```

| `uri` | Credential fields | Notes |
| --- | --- | --- |
| a folder path or `file://` | none | |
| `https://host[/path]` | none; it never sends one | Read only. Follows redirects. `fetch` in `blobSource` replaces the global fetch. |
| `s3://bucket[/prefix]` | `accessKeyId`, `secretAccessKey`, optional `sessionToken` | AWS, or any S3-compatible store (such as R2) through `endpoint`. |

`credentialsEnv` and `--blob-credential` name environment variables, never values, and apply to `s3://` only. Credentials or options on a folder or `https://` source are `store_settings_invalid`, as are `az://`, `gs://` and any other scheme.

For `s3://`, GroveIndex supplies a `key` credential to GroveStore from the named variables. It does not use an AWS profile or platform identity.

For HTTP `put`, send a document such as `{ id: "photo-1", view: "", sha256, mediaType: "image/jpeg" }` in the `documents` array. The empty view name identifies the primary media. Give the SHA-256 digest as 64 lowercase hexadecimal characters and omit any other body. The server reads and verifies the bytes before indexing the document. In a job, a hash that cannot be read fails only its own document.

The server only reads objects by hash from the blob source. It never writes, lists or deletes there. For each view:

- During `sync`, the server skips the read when the index already holds a vector for that hash.
- Bytes that do not match the hash are `hash_mismatch`, and nothing is indexed.
- Media read by reference follows the document size limit: more is `payload_too_large` (HTTP 413).
- A byte-less view's hash the source lacks or refuses is `hash_unresolvable` (HTTP 422), with `details.reason` `"missing"` or `"refused"`. `media` with a hash the index does not hold is `not_found` (404).
