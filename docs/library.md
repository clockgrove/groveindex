# Library

Everything here is exported from `@clockgrove/groveindex`. [Concepts](concepts.md) explains the ideas behind the names, and the [reference](reference.md) has the exact declaration of each export. [Versions](concepts.md#versions) says which of them a release can change.

## Open an index

```ts
import { openIndex, loadSiglip2 } from "@clockgrove/groveindex";

const index = await openIndex({
  backend: "local",
  dir: ".index",
  collection: "photos",
  embedder: await loadSiglip2(".models"),
  fields: { kind: "string", widthPx: "number", tags: "strings", release: "version" },
});
```

`openIndex(options)` returns an `Index`. `backend` is `"local"` or `"server"`; anything else is `invalid_input`.

### Local options

| Option          | Required | What it is                                                                                                                                                                                                                                                         |
| --------------- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `dir`           | yes      | The backend's folder. It holds, by default, the LanceDB store.                                                                                                                                                                                                     |
| `embedder`      | yes      | The first space. It takes images and text.                                                                                                                                                                                                                         |
| `fields`        | yes      | The collection's declared fields, `{ name: type }`.                                                                                                                                                                                                                |
| `collection`    |          | The collection's name. Default `"default"`.                                                                                                                                                                                                                        |
| `spaces`        |          | More embedders, one space each, with distinct ids.                                                                                                                                                                                                                 |
| `pictureOdds`   |          | The factor on the picture model's match odds when a words search [mixes its rankings](concepts.md#how-a-search-ranks); 10 when absent. A higher factor brings pictures without text ahead of documents more readily, so a library of mostly pictures may raise it. |
| `reranker`      |          | The local cross-encoder for the [first ten documents](concepts.md#how-a-search-ranks), or a [hosted one](models.md#hosted-rerankers), applied before the limit. Omit to keep the original order.                                                                   |
| `transcriber`   |          | Turns the audio of changed documents into `transcript` views.                                                                                                                                                                                                      |
| `language`      |          | The language of the collection's speech. Without it, the transcriber finds each recording's.                                                                                                                                                                       |
| `store`         |          | `{ memory: true }`, `{ dir }`, an object-store spec for `openStore`, or an open `Store`. Default `{ dir }`.                                                                                                                                                        |
| `convertWith`   |          | Ids of the converters that convert a folder's documents, besides those a call names. A hosted converter runs only when named here or in the call.                                                                                                                  |
| `source`        |          | When given, `find` refreshes from it first and never waits for another writer.                                                                                                                                                                                     |
| `unchanged`     |          | For an index without a `source`: given the recorded documents, whether what they came from is unchanged. `fresh` reports the answer.                                                                                                                               |
| `readOnly`      |          | Never write. `find` reports whether the store is fresh for the source.                                                                                                                                                                                             |
| `bodyLimit`     |          | The most bytes a pushed document's body may have. Default 256 MiB (`DEFAULT_BODY_LIMIT`).                                                                                                                                                                          |
| `lockTimeoutMs` |          | How long a write waits for its turn in an index folder before `store_locked`. Default 60,000. S3 uses a lease instead.                                                                                                                                             |
| `onProgress`    |          | `(done, total) => void`, called as a refresh from `source` embeds documents.                                                                                                                                                                                       |

With `backend: "local"` it returns a `LocalIndex`, which adds `close()`, [`jobs()`](#ingest-jobs) and `localPaths(ids)`, which maps ids to the source's paths. Close it when you are done.

An S3 write that cannot acquire or renew the [tenant lease](recipes.md#one-writer-per-tenant) throws a retryable `store_locked`. Wait `error.details.retryAfterMs` milliseconds before retrying. A lease lasts 60 seconds from acquisition or renewal. Allow for expiry when reopening a directly closed index.

#### Writing a store adapter

A minor release can change the `Store` interface and its types. See [versions](concepts.md#versions).

Every `Store` must implement `format(): Promise<IndexStatus["format"]>`. A persistent adapter returns `undefined` only for a new root before its first write. On that write, create the [format record](concepts.md#index-format) at the root. Update the writer versions on every later write. Return the record from `format()` without changing it. A nonpersistent adapter such as `MemoryStore` explicitly returns `undefined`.

Refuse reads and writes if an existing index has a missing or unreadable record or an unsupported format. If the adapter lacks `format()` at runtime, `status()` raises a `GroveIndexError` with code `index_format_unsupported`, and served index operations return HTTP 409 with the same code.

### Server options

| Option       | Required | What it is                                                                                   |
| ------------ | -------- | -------------------------------------------------------------------------------------------- |
| `url`        | yes      | The server's base URL.                                                                       |
| `key`        | yes      | An API key or a [signed token](access.md#signed-tokens), given by value.                     |
| `collection` |          | The served collection. Default `"default"`.                                                  |
| `fetch`      |          | Used for every request in place of the global `fetch`.                                       |
| `retries`    |          | How often a request that is safe to repeat is tried again. Default 3.                        |
| `embedder`   |          | When given, this process embeds and sends vectors, never media. Otherwise the server embeds. |
| `spaces`     |          | More spaces after `embedder`. With `embedder`, they must match the server's.                 |

`backend: "server"` opens the [GroveIndex client](#the-groveindex-client), which in Node also reads a document's `file` before sending it.

A client holds no vendor key. The server embeds audio and its hosted spaces from its own environment, and `pending()` prices their image and audio work as a local index does. See [Audio and hosted spaces](server.md#audio-and-hosted-spaces).

## The GroveIndex client

`GroveIndexClient` calls a GroveIndex server from any JavaScript runtime with `fetch`: Node, Cloudflare Workers, browsers, Deno and Bun. It has the same methods, results and errors as a local index. Like a local index it `readsViews`: a `sync` takes a view's `read`, and sends media to a server that keeps its index in a folder [in parts](server.md#media-in-parts), one part at a time. Its entry, `@clockgrove/groveindex/client`, loads no Node module, model or native code. In Node:

```ts
import { GroveIndexClient } from "@clockgrove/groveindex/client";

const index = new GroveIndexClient({
  url: "https://index.example.com",
  key: process.env.GROVEINDEX_API_KEY ?? "",
  collection: "photos",
});
const { hits } = await index.find({ words: "red lantern", deadlineMs: 500 });
```

In a Worker, the key comes from a secret binding. A service binding reaches a server that has no public URL:

```ts
import { GroveIndexClient } from "@clockgrove/groveindex/client";

export default {
  async fetch(request: Request, env: { INDEX: { fetch: typeof fetch }; INDEX_KEY: string }) {
    const index = new GroveIndexClient({
      url: "https://index.internal",
      key: env.INDEX_KEY,
      fetch: (input, init) => env.INDEX.fetch(input, init),
    });
    const words = new URL(request.url).searchParams.get("q") ?? "";
    return Response.json(await index.find({ words, deadlineMs: 500 }));
  },
};
```

- **Documents.** `put` and `submit` take documents with their content, or by `url` or `sha256` for the server to read. The client refuses a `file`; in Node, `readPutFile` from the main entry reads one. `waitForJob(index, job)` waits for a [job](#ingest-jobs).
- **Deadlines.** Every read takes `deadlineMs` and `signal`. The client stops at the deadline and tells the server the time left. Either side fails with `deadline_exceeded`.
- **Retries.** A read is tried again, with growing pauses, when the server cannot be reached, a gateway answers 502, 503 or 504, or the error is `store_locked`, `rate_limited`, `quota_exceeded` or `unavailable`. A write is tried again only on `store_locked`, which means the server did none of it. The pause is at least the error's `retryAfterMs`.
- **Several collections.** `findCollections(["photos", "notes"], query)` searches several of the server's collections in one request and ranks the results together.
- **Tokens.** `mintToken` makes a short-lived [signed token](access.md#mint-from-code) to use as a `key`.
- **Versions.** The client and the server tell each other their version. If they do not share a contract, the call fails with `version_unsupported`.
- **Errors.** The server's errors arrive as the same `GroveIndexError`. A server that cannot be reached is `remote_failed`. A write that ends this way may have been done, or may be finished by the server's next write. Send it again: putting the same document or removing the same id twice changes nothing.

## The Index contract

Every backend implements these methods. Except for the library-only `signal`, their inputs and results survive a JSON round trip.

| Method                                            | Returns                   | What it does                                                                                                                                                                                       |
| ------------------------------------------------- | ------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `find(query)`                                     | `FindResult`              | Ranks documents by words, examples or both, narrowed by filters                                                                                                                                    |
| `put(documents, options?)`                        | `PutResult`               | Indexes documents you hand over, by id                                                                                                                                                             |
| `patch(selector, fields)`                         | `{ patched, queued }`     | Sets declared fields on documents of any origin without converting or embedding. Documents a job has yet to index get them too, and `queued` counts those.                                         |
| `remove(selector)`                                | `{ removed, queued, at }` | Removes pushed documents by id or filter, or with `{ all: true }` the whole collection. Documents a job has yet to index are taken back too, and `queued` counts those.                            |
| `outliers({ ids })`                               | `OutliersResult`          | The listed documents by distance from the rest, most distant first. Only documents with an image or audio view count; with fewer than three, the ranking is empty.                                 |
| `status({ checkDrift? })`                         | `IndexStatus`             | Collection, backend, embedder, document count, freshness, audio decoders, and with `checkDrift` each hosted space's `drift`                                                                        |
| `collections(options?)`                           | `CollectionInfo[]`        | The collections in the store this index lives in, as `listCollections` lists them; a client asks the server's `GET /v1/collections`                                                                |
| `describe(options?)`                              | `IndexDescription`        | Backend, collection, embedder, every space with its inputs, `media`, transcriber, fields                                                                                                           |
| `warm(options?)`                                  | `{}`                      | Opens existing tables and loads the query models used by the collection’s spaces                                                                                                                   |
| `sync(request)`                                   | `SyncResult`              | One step of a sync. `syncSource` drives it.                                                                                                                                                        |
| `pending(request)`                                | `PendingResult`           | Counts what a sync would embed, per space, without embedding                                                                                                                                       |
| `heldViews({ views, kind? })`                     | `{ views }`               | Which view hashes of one kind (`image` default, or `audio`) already have vectors                                                                                                                   |
| `submit?(request)`                                | `IngestJobStatus`         | Records an [ingest job](#ingest-jobs) for documents given inline, by URL or by hash                                                                                                                |
| `job?(id)`, `controlJob?(id, action)`             | `IngestJobStatus`         | Reads a job, or applies `"pause"`, `"resume"` or `"cancel"` to it. A custom backend may leave out the job methods.                                                                                 |
| `exampleVector(example, space?, { embedQuery? })` | `number[] \| null`        | The vector an example ranks by in one space, or `null` when there is none. A hosted space embeds an image or audio example only with `embedQuery: true`; otherwise it answers from stored vectors. |

### Read deadlines and cancellation

New methods on `Index` will be optional, as `submit`, `job` and `controlJob` are, so an existing backend keeps working. An unknown job is `not_found` from `job` and `controlJob`.

Every read, local or through a client, accepts an optional `deadlineMs` (a nonnegative integer in milliseconds) and `signal` (an `AbortSignal`). Pass them on the request to `find`, `outliers`, `get`, `list`, `pending` and `heldViews`, in the options to `describe`, `collections`, `status` and `warm`, or in the third argument to `exampleVector`. The local `hasMedia` check takes the same request options. Pass the options directly to the local `format` and `ready` probes. The [HTTP `media` operation](server.md#read-media-by-hash) accepts `deadlineMs` in its POST body.

```ts
await index.warm({ deadlineMs: 30000 });
const controller = new AbortController();
const result = await index.find({
  words: "red lantern",
  deadlineMs: 500,
  signal: controller.signal,
});
```

Zero expires immediately. If the budget expires or the signal aborts, the read rejects with a `GroveIndexError` whose code is `deadline_exceeded` (HTTP 504). A native operation already in progress may finish, but its result is discarded. If a source refresh has started writing a batch, it finishes that batch to keep the index consistent. You never get a partial ranking.

A custom store needs `clearBuiltFrom` to refresh an existing build when a read has a deadline or signal. Without that hook, the refresh fails with `invalid_input` before replacing or removing documents so a cancelled refresh cannot leave new rows under an earlier build head.

Call `warm` before the first query to pay the table and model startup cost in advance. Through a client, this warms the selected collection on the server. [Check readiness](server.md#warm-up-and-health) with `GET /readyz` before sending traffic. `GET /healthz` checks only that the process is up.

### find

```ts
const result = await index.find({
  words: "red lantern",
  like: [{ id: "lamps/lantern.png" }, { image: toBase64(bytes) }],
  where: ["widthPx>=64", "tags=night"],
  filter: [{ field: "kind", op: "in", value: ["lamp", "torch"] }],
  limit: 10,
});
```

| Query key     | What it is                                                                                                                                                                                                                                |
| ------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `words`       | Words to search by.                                                                                                                                                                                                                       |
| `like`        | One example or a list. See the table below.                                                                                                                                                                                               |
| `where`       | A `where` expression or a list of them, as in [`gidx find`](cli.md#gidx-find).                                                                                                                                                            |
| `filter`      | Structured terms: `{ field, op, value }`, with `op` one of `=`, `!=`, `<`, `>`, `<=`, `>=`, `has` (on `strings`), `in` (with a list).                                                                                                     |
| `mode`        | `"hybrid"` (default) combines BM25 and vector rankings by reciprocal rank fusion. `"keyword"` uses only BM25. `"vector"` uses only vectors. There are no per-signal weights.                                                              |
| `minScore`    | Keep scores at or above this number. Scores depend on which rankings participate.                                                                                                                                                         |
| `passages`    | List up to this many matching passages of each hit, 1 to 20, in its `passages`.                                                                                                                                                           |
| `context`     | The most characters of text around its matches each hit returns, up to 200,000, in its `context`. Absent or 0, none. See [context](concepts.md#context).                                                                                  |
| `include`     | Pass `["documentText"]` to request the whole document text in addition to the passage.                                                                                                                                                    |
| `cursor`      | The previous page's `nextCursor`.                                                                                                                                                                                                         |
| `collections` | Taken only by `POST /v1/find` (the client's `findCollections`), which searches these collection names. A collection's own `find` refuses it.                                                                                              |
| `limit`       | The most hits per page. Default 20, or 10 with `context`, or the server maximum if smaller.                                                                                                                                               |
| `embedQuery`  | `false` leaves the words out of every embedder; `true` also sends an example picture or recording to a hosted space. Left out, a space is named in `spacesLeftOut`. `embedWords: false` on `openIndex` turns the words off for the index. |

In a caller's `filter`, a document without the field matches `!=` for every field type. In a key's or token's base filter a missing value fails every comparison, `!=` included; see [base filters](access.md#base-filters).

| Example              | Means                                             |
| -------------------- | ------------------------------------------------- |
| `{ id }`             | An indexed document with an image or audio view   |
| `{ uri }`            | The same, by its URI                              |
| `{ image }`          | Encoded image bytes, base64                       |
| `{ audio }`          | Encoded audio bytes, base64                       |
| `{ vector, space? }` | A vector in a space (the first space when absent) |

A text-only document given as `{ id }` or `{ uri }`, such as a pushed markdown note, is `invalid_input`. All `where` and `filter` terms must hold. `FindResult` is `{ hits, fresh, indexes, nextCursor? }`, where `indexes` gives each index's `collection`, `backend`, `fresh` and `builtFrom`.

`get({ id, text: {} })` returns a document with its text as `text: { content, offset, length, nextOffset? }`. The text is up to `limit` characters, 20,000 when absent and at most 200,000, from `offset` or around the passage at `view`, such as a hit's. Continue at `nextOffset`. A document without text has no `text`, and an unknown view is `not_found`.

Each hit (`IndexHit`) has:

| Key                       | What it is                                                                                                   |
| ------------------------- | ------------------------------------------------------------------------------------------------------------ |
| `collection`, `id`, `uri` | Which document                                                                                               |
| `rank`, `score`           | Its place and score (the raw score for a single ranking in a local search)                                   |
| `view`, `media`           | The best-matching view and its kind (`image`, `audio`, `video`, `transcript`, `text`)                        |
| `anchor`                  | Where that view lies, when anchored                                                                          |
| `fields`                  | The document's field values                                                                                  |
| `text`                    | The matched view's passage, when available                                                                   |
| `passages`                | When requested, the document's matching passages: `{ view, media, anchor?, text?, score }`                   |
| `context`                 | When requested, the text around the document's best passages, in reading order: a list of `{ text, offset }` |
| `documentText`            | Whole document text, when requested and available                                                            |
| `provenance`              | `origin`, and for pushed documents `via`, `sourceUri`, `retrievedAt`, `pushedAt`, `client`                   |
| `metadata`                | What a pushed document or source attached                                                                    |
| `signals`                 | Each ranking that placed it: `{ signal, space?, example?, rank, score }`                                     |

Keyword mode requires words and rejects `like`. Vector mode requires words, examples or both.

Each ranking supplies up to `max(100, 4 * limit)` candidate rows. Keep the query, including `limit`, and the data unchanged when paging. Ranks continue across pages of the same candidate set. Stop when `nextCursor` is absent. A cursor is opaque: pass it back as given and do not read or build one. For example, with a local index or the [remote client](#remote-options):

```ts
const query = { words: "red lantern", mode: "keyword", limit: 5 } as const;
let page = await index.find(query);
for (;;) {
  for (const hit of page.hits) console.log(hit.rank, hit.id, hit.text);
  if (!page.nextCursor) break;
  page = await index.find({ ...query, cursor: page.nextCursor });
}
```

A client is bound by the [server's per-tenant caps](server.md#query-caps). By default a request allows 100 hits, 16 examples totalling 8 MiB, 8 collections and 64 filter terms. Reduce a query that exceeds a cap (`invalid_input`). When the tenant already has 16 reads in progress, the client throws `quota_exceeded`. Wait `details.retryAfterMs` milliseconds before trying again.

### put and remove

```ts
await index.put({
  id: "notes/1",
  markdown: "# Harbour at dawn",
  via: "fetch",
  sourceUri: "https://example.com/a",
});
await index.put([{ id: "img/1", bytes: toBase64(png), mediaType: "image/png" }]);
await index.remove(["notes/1"]);
```

Both `patch` and `remove` accept a single id, an array of ids or a nonempty filter. Only declared fields can appear in mutation filters. All terms must match. `patch` applies to both pushed and synced documents. `remove` filters select only documents added by `put`, and `remove` refuses an explicit id from another origin with `conflict` (HTTP 409), while a filter skips other origins' documents. `remove({ all: true })` removes every document of the collection, whoever added it. Unknown ids are skipped. [Removed documents](privacy.md#removed-documents) says when every copy is gone. The count is in documents, even when a document has several views.

For a collection with a declared string field `state`:

```ts
await index.patch("notes/2", { state: "private" });
await index.patch(
  { filter: [{ field: "state", op: "=", value: "draft" }] },
  { state: "published" },
);
await index.remove({ filter: [{ field: "state", op: "=", value: "expired" }] });
```

Pass a nonempty set of declared fields to `patch`. It preserves other fields, media and vectors. An undeclared field in the update or filter fails with `invalid_input`. Both writes commit before returning and never enter a job. A remote index requires [unfiltered write access](access.md).

A `PutDocument` has an `id` and exactly one body:

| Body                    | What it is                                                                                                     |
| ----------------------- | -------------------------------------------------------------------------------------------------------------- |
| `markdown`              | The text, as markdown                                                                                          |
| `bytes` and `mediaType` | File bytes, base64, and their media type                                                                       |
| `file`                  | A path the calling process reads. A server never reads a path a request names.                                 |
| `document`              | A canonical document in GroveConvert's format, checked against its JSON Schema (see [Documents](documents.md)) |

Optional keys: `uri` (defaults to `sourceUri`, then `id`), `fields` (declared ones only), `metadata`, `assetBytes` (with `document`: the base64 bytes of its extracted assets, by asset id), `screenshot` (a base64 image, indexed as an extra view), `collection` (must match the index's), `via`, `sourceUri` and `retrievedAt`. Any other key is `invalid_input`.

A PNG, JPEG, WebP or GIF image and any `audio/…` recording are indexed as themselves. [GroveConvert](https://github.com/clockgrove/groveconvert) converts every other file, whatever [formats](https://github.com/clockgrove/groveconvert/blob/main/docs/formats.md) it reads, to a canonical document whose markdown is split into anchored views, so a hit names its page, section, moment or sheet range ([Documents](documents.md)). GroveIndex keeps no copy of a pushed file. A file GroveConvert does not read is `unsupported_media`. A body over `bodyLimit` is `payload_too_large`, naming the limit. `readPutFile(doc, limit?)` turns a `file` document into a `bytes` one, with the media type GroveConvert detects unless the document gives one.

`put(documents, { transcriber, client })`: `transcriber` allows a paid or off-machine transcriber to run on the audio; `client` is the MCP client's `{ name, version }`. `PutResult` is one of two shapes. A written put answers `{ writtenIds, unchangedIds, embeddedImages, embeddedTexts, embeddedAudio, transcribedS }`, with the ids as lists. A put that queued a job answers `{ job }` (`Queued`). Tell them apart with `"job" in result`. A written put also answers `unread?: [{ id, code, message }]`, present only when nonempty: each GroveConvert warning of a pushed document and its attachments, written or unchanged, and the transcriber's `decode_failed` warning that speech may be missing. Re-sending unchanged content writes nothing. Provenance does not count as content.

### Ingest jobs

A job indexes documents in the background and survives a crash, a restart or a [power cut](concepts.md#what-saved-means). A local index kept in a folder or an S3 bucket has them:

```ts
const jobs = await index.jobs();
const { job } = await jobs.submit({
  documents: [
    { id: "note", markdown: "A red lantern." },
    { id: "talk", url: "https://example.com/talk.wav", mediaType: "audio/wav" },
  ],
});
const { outcome, committed, failed, errors } = await jobs.wait(job);
```

`index.jobs({ blobs?, claimMs? })` opens the index's jobs once (`claimMs` is for a bucket) and continues any an earlier process left unfinished. `submit` returns as soon as every document is recorded.

| Method                                                 | What it does                                                                                                                                                     |
| ------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `submit({ documents, runId?, client?, transcriber? })` | Records a job for documents as `put` takes them, or by `url` or `sha256`, and returns its status                                                                 |
| `sync(request)`                                        | As `Index.sync`, but queues what was sent and what to remove, and names the `job`                                                                                |
| `status(job)`                                          | The `IngestJobStatus`: its `outcome`, its price, documents counted by state, an error for each that failed, and `unread?`, the same list a written `put` answers |
| `control(job, "pause" \| "resume" \| "cancel")`        | Pauses, resumes or cancels it. Documents already committed stay                                                                                                  |
| `wait(job)`                                            | Resolves once it is `committed`, `failed`, `cancelled` or `paused`                                                                                               |
| `stop()`                                               | Stops after the document in progress. `index.close()` does this too, so await it when you use jobs                                                               |

The same jobs are reached through `index.submit`, `index.job` and `index.controlJob`, which also work through a client. A client's `put` of 64 documents or more returns the queued `PutResult`, which holds only the `job`:

```ts
const { job } = await client.submit({ documents });
const status = await waitForJob(client, job);
```

- **Sources.** `{ id, url, mediaType }` is fetched when the document's turn comes, over public `https` only, up to 64 MiB in 30 seconds. `{ id, sha256, mediaType }` is read from the blob source in `blobs`. A document sent in the request may take up to 64 MiB as JSON. A server with less than 4 GB of memory [takes less](operations.md#memory).
- **Queue.** In a folder, the [ledger](concepts.md#the-ingest-ledger) is the queue and the record, and submitted documents wait under `queue/` until they are committed. In a bucket, the `ingest` table is, and submitted documents wait under `ingest/` until their job ends. Either keeps a URL as given, a signed one included, until the record is dropped, [30 days or more](concepts.md#the-ingest-ledger) after it was sent.
- **Price.** Hosted work is priced for the whole job before any of it is sent. The price is `"unknown"` when it is unpublished or a document cannot be read yet.
- **Failures.** A document gets three attempts, spaced by backoff, and then fails with its error while the rest of the job commits. An embedding service that limits its rate (`rate_limited`) or fails (HTTP 5xx) costs no attempt for the first day: the document waits as long as the service asks, or 10 seconds. When nothing can be processed, for example because another writer holds the store, `blocked` says why and the job tries again without charging a document.
- **Resends.** The same request is the same job while its result stands, so a resend embeds and writes nothing. If the job failed or its documents changed since, the request becomes a new job. `runId` starts a new run: the same `runId` and documents give the same job while its result stands, and a new `runId` runs again, so URLs are fetched again. It is not an idempotency key.
- **Unknown job.** A job id the index does not hold is `not_found` from `job`, `controlJob` and `IngestJobs.status`, as over HTTP.
- **Order.** The last write of a document wins, whether a job or a direct `put` or `remove` by id made it. Earlier ones end `superseded`. In a folder, a write that waits ends `superseded` as soon as a later put or removal of its document is recorded, and stays so if the later one fails or is cancelled. A `patch` or `remove` holds when it is answered, also while a save of the document waits: the indexed document is changed at once, and the waiting save is indexed with the patch, or not at all when the removal chose it. A removal by filter chooses a waiting save by the fields it was sent with, so a save that no longer matches still lands. The rest of this paragraph is about a bucket. An earlier put waits while a later write is in the queue, and is indexed only if every later one fails or is cancelled. A queued removal does not wait. A direct `patch` or `remove` reaches queued documents too. A filter compares the fields each was sent with, and if a removal takes the last version of a document, it takes all of it, even if that version would have failed and an earlier one not. One document can count in both `removed` and `queued`. A job with nothing left but such puts says so in `blocked`, with the code `conflict`. Do not send it again: that makes a new, later write. Waiting for it takes as long as the later job, and a paused one holds it for as long as it is paused. A sync whose documents a later write replaced is not recorded in `builtFrom`; the next sync records it.
- **Long sources.** Audio and video are embedded in overlapping time windows and paged documents ten pages at a time. A retry repeats only the span that was interrupted.

### Mapped formats

| Export                              | What it does                                                                                                                                                                                   |
| ----------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `fromFormat(format, result, opts?)` | Maps a tool result in a given format to `PutDocument[]`. Options: `fetchScreenshot`, `limit`. An unknown format or a result of the wrong shape is `invalid_input`.                             |
| `PUT_FORMATS`                       | The formats a caller can give: `firecrawl` and `workiq`                                                                                                                                        |
| `FORMAT_FIELDS`                     | The fields the mapped documents use: `title`, `description`, `language`, `etag`, `contentType`, `sensitivityLabel` (strings) and `statusCode` (number). An index that puts them declares them. |
| `fetchPublicImage(url, opts?)`      | Downloads an image from a public `https` address and returns it base64. No redirects; options `limit` and `timeoutMs` (30 s, for the whole download).                                          |

[Agent push](agents.md) has the mappings.

## Sync from a source

| Export                                                                                               | What it does                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| ---------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `syncSource(index, source, options?)`                                                                | Lists the source, then loads and sends only what the index asks for. When a server queues the work, it waits for the jobs, counts the documents that failed in `failed` and lists them in `errors`; with `wait: false` against an index that queues it returns `{ jobs, leftOut?, unread? }` (`SourceSyncQueued`) instead of the written answer. The return type is `SourceSyncResult`. Options: `rebuild`, `batch` (documents per request, default 64), `transcriber`, `wait`. |
| `waitForJob(index, job, { signal? })`                                                                | Resolves with the job's status once it has ended or been paused                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `pendingSource(index, source, options?)`                                                             | Counts what `syncSource` would embed, sending hashes and text, never media bytes. Option: `rebuild`.                                                                                                                                                                                                                                                                                                                                                                            |
| `folderSource(dir, { ffmpeg?, env?, sceneThreshold?, frameEveryS? })`                                | A plain folder as a `Source`, as `gidx index` reads it. `sceneThreshold` (default 0.4, above 0 and below 1) and `frameEveryS` (default 10) choose a video's frames, as `--scene-threshold` and `--frame-every` do.                                                                                                                                                                                                                                                              |
| `folderSource(dir, { stateDir?, converters?, convertWith?, onConvert? })`                            | Converts every file that is not an image, audio or video through GroveConvert, as [Documents](documents.md#documents-in-a-folder) says. `stateDir` holds the conversion cache and ledger (in memory when absent), `converters` adds converters such as a hosted one, `convertWith` names the converters to use, and `onConvert(path, converter)` is called once per file actually converted.                                                                                    |
| `indexFolder(index, folder, options?)`                                                               | Syncs the folder into the index, converting with the converters `options.convertWith` and the collection's `convertWith` name.                                                                                                                                                                                                                                                                                                                                                  |
| `pendingFolder(index, folder, options?)`                                                             | A `PendingResult` with `conversion`, counted before any conversion: `files` and `pages` to convert, `hosted` by converter with its `files`, `pages` and `price` (`{ usd }` or `"unknown"`), and the `ids`. Nothing is converted or sent.                                                                                                                                                                                                                                        |
| `folderStatus(index, folder, options?)`                                                              | The index's `IndexStatus`, whose `conversion` lists the `converters` that can run here, those `missing` (with their install command), `warnings` and `stale` conversions (`converter_revised`).                                                                                                                                                                                                                                                                                 |
| `feedSource({ feeds?, opml?, cacheDir, publicOnly?, ffmpeg?, env?, sceneThreshold?, frameEveryS? })` | Podcast feeds (URLs, or the path of an OPML file) as a `Source`, as [`gidx index --feed`](cli.md#podcast-feeds) reads them. Enclosures and transcripts are cached under `cacheDir`; `publicOnly` fetches only public `https` addresses.                                                                                                                                                                                                                                         |
| `FEED_FIELDS`                                                                                        | The feed source's fields: `feed`, `published`, `duration`, `enclosureType`, `media`                                                                                                                                                                                                                                                                                                                                                                                             |
| `FOLDER_FIELDS`                                                                                      | The folder's fields: `folder`, `name`, `ext`, `size`, `media`, and from a saved public hit's sidecar `provider`, `licence`, `licenceVersion`, `licenceUrl`, `attribution`, `landing`, `creator`, and `FORMAT_FIELDS`                                                                                                                                                                                                                                                            |
| `sha256Hex(data)`                                                                                    | The lower-case hex sha256 of bytes or a string                                                                                                                                                                                                                                                                                                                                                                                                                                  |

`folderSource` reads [JSON sidecars](cli.md#gidx-index) beside files. Extra fields travel in `SourceDocument.sidecar` and appear in a hit's `fields`. `syncSource(index, folderSource(root))` reports malformed JSON, invalid fields and clashes with built-in fields in the result’s `leftOut` array and still indexes the file. When listing directly, pass `onLeftOut` to `folderSource` or call `list(undefined, onLeftOut)` to collect sidecar diagnostics. Without either callback, `folderSource(root).list()` throws `invalid_input` for malformed sidecar JSON.

### Web pages

`webSource(options)` is a `Source` that indexes web pages, as `gidx index --urls` and `--sitemap` do. Each page is one document with origin `web`; see [web pages](cli.md#index-web-pages) for its views and fields.

```ts
import {
  WEB_FIELDS,
  defaultStateDir,
  loadSiglip2,
  loadTextModel,
  openIndex,
  playwrightCapture,
  syncSource,
  webSource,
} from "@clockgrove/groveindex";

const index = await openIndex({
  backend: "local",
  dir: ".index",
  embedder: await loadSiglip2(".models"),
  spaces: [await loadTextModel(".models")],
  fields: WEB_FIELDS,
});
await syncSource(
  index,
  webSource({
    sitemap: "https://example.com/sitemap.xml",
    stateDir: defaultStateDir(),
    capture: () => playwrightCapture(),
  }),
);
```

To have a service capture the pages, name it with `captureWith` in place of `capture`. It takes any `PageCapture` of [GroveConvert](https://github.com/clockgrove/groveconvert/blob/main/docs/capture.md). `pendingSource` asks the service for nothing and reports the pages it would capture and their price, or `"unknown"`, in `capture`. [Capture pages with a service](cli.md#capture-pages-with-a-service) has the rules.

```ts
import { contextDevCapture } from "@clockgrove/groveconvert/capture";

const source = webSource({
  sitemap: "https://example.com/sitemap.xml",
  stateDir: defaultStateDir(),
  captureWith: contextDevCapture({ keyEnv: "CONTEXT_API_KEY" }),
  retention: "provider-terms", // the service keeps what it is sent under its own terms
});
const { capture } = await pendingSource(index, source); // { service, pages, price, ids }
await syncSource(index, source);
```

| Export                        | What it does                                                                                                                                                                                                                                                                     |
| ----------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `webSource(options)`          | The source. `WebSourceOptions`: `urls`, `urlFile`, `sitemap`, `capture` (a factory) or `captureWith` (a service) with its `retention` and `isIndexed`, `stateDir`, `viewport`, `robots`, `force`, `fetch`, `maxTiles` and `onSkip` (called with each skipped `{ url, reason }`). |
| `WEB_FIELDS`, `WEB_ORIGIN`    | The fields (`title`, `host`, `finalUrl`, `capturedAt`) and the origin (`"web"`)                                                                                                                                                                                                  |
| `Capture`                     | The renderer contract: `id`, `capture(url, { viewport })` returning a `CapturedPage` (`finalUrl`, `status`, `headers`, `html`, `title`, a `viewport` PNG and a `fullPage` PNG), and an optional `close()`. Any renderer can plug in.                                             |
| `playwrightCapture(options)`  | A `Capture` on Playwright. Options: `channel`, `connect`, `connectOverCDP`, `timeoutMs`. A browser that cannot be launched or reached is `browser_missing`.                                                                                                                      |
| `ScriptedCapture`             | A `Capture` that renders nothing, for offline runs and tests                                                                                                                                                                                                                     |
| `setupWeb(options)`           | Installs the Chromium headless shell, or records a `channel`, `connect` or `connectOverCDP` choice, in `<stateDir>/web/browser.json`                                                                                                                                             |
| `readBrowserChoice(stateDir)` | The recorded choice, `{}` when none                                                                                                                                                                                                                                              |
| `defaultStateDir()`           | The state folder: `GROVEINDEX_STATE`, then `$XDG_CACHE_HOME/groveindex`, then `%LOCALAPPDATA%\groveindex` on Windows, then `~/.cache/groveindex`                                                                                                                                 |

Hosted capture services are not built in. Their output reaches GroveIndex through `put` (hand over the `markdown` and a `screenshot`) or by piping a tool's JSON into `gidx put`.

A `Source` has:

| Member                 | Required | What it does                                                                                            |
| ---------------------- | -------- | ------------------------------------------------------------------------------------------------------- |
| `list()`               | yes      | Every document, cheaply: `id`, `uri`, `path`, `version`, `text?`, `fields?`, `provenance?`, `metadata?` |
| `load(doc)`            | yes      | One document's `bytes` and `views`, read only when the index asks                                       |
| `origin`               |          | The origin its documents carry. Default `"source"`. `"push"` is reserved.                               |
| `head()`               |          | The commit the source is on, recorded as `builtFrom.head`                                               |
| `changedSince(commit)` |          | Whether anything it covers changed since that commit                                                    |
| `clean()`              |          | `false` when it has uncommitted changes; a sync then fails with `source_unclean`                        |
| `decoders()`           |          | The audio decoders `load` uses, for `status()`                                                          |

A loaded view (`LoadedView`) is `{ view, kind?, anchor?, image?, audio?, text?, sha256?, read?, size? }`. `kind` defaults to `image`. A view of a long recording can give `read` in place of its bytes, with `kind`, `sha256` and `size`: a function that reads the bytes, the same ones each time it is called. The index then holds only the views it is working on. The [recipes](recipes.md#index-your-own-catalog) show a full source.

`SyncResult` is one of two shapes, told apart by `"job" in result`. A written step is `SyncWritten`: `{ needed, leftOut?, unread?, failed?, errors?, written, removed, embeddedImages, embeddedTexts, embeddedAudio, embeddedVideo, transcribedS }`. `failed` is a count and `errors` lists `{ id, error }` as in `IngestJobStatus`; they appear together when a job failed documents. A queued step is `SyncQueued`: `{ job, needed?, unread? }`, where `needed` is present only while the sync still wants content. `unread`, when present, lists the documents whose content, or part of it, could not be read, each as `{ id, code, message }`. `PendingResult` adds per-space counts (`spaces`), `audioWindows`, `transcribeS` and a `fingerprint`.

## Search across indexes

| Export                       | What it does                                                                                                                                                                                                                                                                                                                                                                                               |
| ---------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `findAcross(indexes, query)` | One query over several indexes, local or on a server, merged per signal by score, then fused by rank per input and across inputs. A single index mixes its words' signals by score, which is anchored in that index, so several indexes fuse by rank. Ties break by the order the indexes are given, then each index's own order. They must describe the same spaces, or it fails with `embedder_changed`. |
| `fuseHits(lists, k?)`        | Fuses hit lists by Reciprocal Rank Fusion. A document is its collection and id.                                                                                                                                                                                                                                                                                                                            |

The indexes must have the same spaces: the same embedders at the same revisions, whichever machine each index is on. `findAcross` checks this before it searches. A server's index works with a key or token that sees only some documents. Such a credential cannot read an example's vector, so an example must be one that another of the indexes holds, or a `{ vector }`.

Several collections of one server are searched in a single request, as `findCollections` does.

Each example counts as one input across all its spaces. Its order comes from the signals' ranks, so it can differ from a direct `find` on the one index that has hits.

With multiple indexes, `findAcross` uses Reciprocal Rank Fusion even when only one index has hits. For a single ranking, the first hit scores 1/61 and the second scores 1/62. With just one index supplied, `findAcross` returns its `find` result directly.

## Embedders and transcribers

To use a [local model server](hosted.md#local-model-servers), pass `localTextEmbedder` in `spaces` in place of `loadTextModel`. For example, with the baseline media models installed:

```ts
import { loadClap, loadSiglip2, localTextEmbedder, openIndex } from "@clockgrove/groveindex";

const text = await localTextEmbedder({
  baseUrl: "http://127.0.0.1:11434/v1",
  model: "qwen3-embedding:4b",
});
const index = await openIndex({
  backend: "local",
  dir: ".index",
  collection: "media",
  embedder: await loadSiglip2(".models"),
  spaces: [text, await loadClap(".models")],
  fields: {},
});
```

Optional `keyEnv` names the environment variable containing the bearer key. Set `dimension` to the expected vector length or let the embedder probe once with fixed text. Set `allowPublic: true` only if you intend to send text to [another address](privacy.md). The embedder budgets passages by UTF-8 byte length. The server handles tokenization. After indexing, `(await index.status()).localEndpoint` reports the recorded host, model, dimension and whether the address is local.

Local loaders automatically try CUDA on Linux x64, DirectML on Windows x64 or CoreML on macOS arm64. Other machines use CPU. An acceleration failure triggers a warning and a retry on CPU. Set `GROVEINDEX_DEVICE=cpu` for the process or wrap model creation in `withDevice` to force CPU for specific models.

```ts
import { loadTextModel, withDevice } from "@clockgrove/groveindex";

const text = await withDevice("cpu", () => loadTextModel(".models"));
```

The model keeps its device choice after the callback returns. Use `withDevice("auto", ...)` to select [automatic acceleration](models.md#hardware-acceleration) even when the environment specifies CPU.

All spaces in a local index share passage boundaries and formatting. `openIndex` accepts at most one `passageModel` across `embedder` and `spaces`. Hosted embedders all share one, which counts characters, so they work together but not beside a local passage encoder.

| Export                                         | What it is                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| ---------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `loadSiglip2(modelsDir)`                       | The SigLIP2 embedder (`siglip2-base`, 768 dimensions; images and text). `model_missing` until set up.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `loadTextModel(modelsDir)`                     | Bekko (`bekko-embedding-v1-a25m`, 384 dimensions). Add it to `spaces` for [contextual text and transcript search](models.md).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `loadReranker(modelsDir)`                      | Loads the MiniLM cross-encoder (`ms-marco-MiniLM-L-6-v2`). Pass it as `reranker` to `openIndex`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `loadClap(modelsDir)`                          | The CLAP audio embedder (`clap-htsat-unfused`, 512 dimensions; audio and text). Pass it in `spaces`. `model_missing` until set up.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `loadSpeech(id, modelsDir)`                    | The speech model `id` names, run by [GroveConvert](https://github.com/clockgrove/groveconvert): `parakeet-tdt-0.6b-v3` or `whisper-large-v3-turbo`. Pass it as `transcriber`. `model_missing` until set up. Parakeet covers [European languages](models.md#the-language-of-recordings); Whisper detects most others. `chooseSpeech(modelsDir, id)` records the choice `gidx` loads, and `chosenSpeech(modelsDir)` reads it: the default, Parakeet, when none is recorded, `invalid_input` when the record cannot be read or names no speech model.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `ScriptedEmbedder(dimension?, { paid? })`      | Deterministic images and text for tests. Text is a bag of hashed words. An "image" is embedded through its bytes read as UTF-8 text.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `ScriptedAudioEmbedder(dimension?, { paid? })` | Deterministic audio and text for tests. A WAV's samples are read as character codes.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `ScriptedTranscriber({ segmentS? })`           | Deterministic transcriber for tests. Each line of a recording's heard text is one segment.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `hostedEmbedder(options)`                      | A paid embedder served by a hosted route: `{ route, vendor, model, key: { keyEnv } \| { profile }, dimension?, region?, baseUrl?, countTokens?, jobs?: { pollIntervalMs?, timeoutMs? }, dataCollection?, provider?, onUsage? }`. `dataCollection: "deny"` and `provider` (OpenRouter's provider slug to pin; default the one listed, required for a model not listed) apply to `openrouter` only, which always sends `zdr: true`; its models are in [OpenRouter embedding models](openrouter.md). `embedder.usage` lists the last 1000 successful requests, oldest first, as `{ route, vendor, model, input, count, promptTokens?, cost?, isByok? }`; `cost` and `isByok` are what OpenRouter reports. `onUsage` is called with each; an error it throws reaches the caller as thrown and stops the call, with that request already in `usage`. Its id is `<route>/<vendor>/<model>`. `profile` is for `bedrock` only, which needs `region` and sends to `baseUrl` when given, else to the region's runtime host. When the model takes documents it also has `embedDocuments(pages)` for page images. See [Use a hosted embedder](hosted.md). |
| `hostedEmbedder(...).spent()`                  | What its requests cost: `{ requests, usd, billedUnits }`. `requests` counts the requests that returned. `usd` sums the cost the Gateway (`providerMetadata.gateway.cost`) or OpenRouter (`usage.cost`) reports in each response, and is `"unknown"` when any request reported none, as on every other route. `billedUnits` sums the units Cohere reports (`inputTokens`, `imageTokens`). Nothing is estimated.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `inputsOf(embedder)`                           | What an embedder takes: its `inputs`, else what its methods provide                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `normalize(vector)`, `cosine(a, b)`            | Vector helpers                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |

To plug in your own model, implement `Embedder`:

```ts
interface Embedder {
  readonly id: string; // stable name
  readonly revision: string; // pinned weights revision
  readonly dimension: number;
  readonly paid?: boolean; // each call costs money
  readonly inputs?: readonly ("image" | "text" | "audio" | "video")[];
  embedTexts(texts: string[]): Promise<Float32Array[]>; // unit vectors
  embedImages?(images: Uint8Array[]): Promise<Float32Array[]>; // encoded image bytes
  embedAudio?(clips: Uint8Array[]): Promise<Float32Array[]>; // encoded audio bytes
  embedVideo?(clips: Uint8Array[]): Promise<Float32Array[]>; // encoded video bytes
  readonly jobs?: JobEmbedding; // inputs embedded as asynchronous jobs
}

interface JobEmbedding {
  readonly inputs: readonly ("image" | "text" | "audio" | "video")[]; // sent as jobs
  readonly pollIntervalMs: number;
  readonly timeoutMs: number; // how long one sync waits
  submit(kind: "image" | "text" | "audio" | "video", media: Uint8Array): Promise<string>; // the job id
  poll(
    job: string,
  ): Promise<
    | { status: "processing" }
    | { status: "ready"; segments: { startS?: number; endS?: number; vector: Float32Array }[] }
    | { status: "failed"; reason: string }
  >;
}
```

A sync records each job's id in the store before it waits, so a sync that stops resumes the job instead of submitting again. Each ready segment with a span becomes its own row, anchored `startS`/`endS`; a single segment without one is the input's vector. A store keeps these records with its vector cache (`jobs`, `recordJobs`, `removeJobs` on `Store`, `JobRecord`), and drops them with it.

For a hosted space, `pending()` reports `units` and `price` per space, and a total `price`: a figure in US dollars `{ usd }`, or `"unknown"` where the price is unpublished or the work is not measured. `units` is `{ texts, tokens?, images, pixels?, audio, audioS?, video, videoS? }`: `tokens` only when `hostedEmbedder` was given `countTokens` (the model's tokenizer), `pixels` when every image's header gives its size, and seconds when every clip has them, from its view's time anchor, else from the WAV or MP4, MOV or M4A header (a fragmented MP4, whose movie header gives no length, leaves seconds absent). A clip whose job a stopped sync left running is not counted: the next sync only polls its recorded id. The first write with a hosted space embeds `CANARY_TEXT` (exported) in it and stores the vector in the vector cache, which a rebuild keeps. `pending()` counts that text, and its tokens, in the space while it is missing, and the sync that embeds it counts it in `embeddedTexts`. `status({ checkDrift: true })` embeds the canary again in each hosted space and returns `drift: [{ space, cosine }]`, the cosine of the stored and fresh vectors as a number, or `null` when no canary is stored yet (nothing is sent then). Without `checkDrift` nothing is embedded and `drift` is absent. `describe()` lists a hosted space's `hosted` route, model, key variable name and published `prices`.

A `Transcriber` is `{ id, revision, paid, leavesMachine, transcribe(audio, { language?, signal? }) }`. A recording is transcribed whole: `audio` is its pieces in time order, each `{ samples, sampleRate, startS }` with mono samples, and `transcribe` returns `{ segments, language?, audioS, warnings }`, where a segment is `{ startS, endS, text }` on the recording's timeline. A document's `audio` views with a time anchor are the pieces of one recording, and an `audio` view without one is a recording of its own. Views to transcribe hold WAV bytes. Without `language`, the transcriber finds the language itself.

## Model setup

| Export                                                                  | What it does                                                                                                              |
| ----------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| `setupModel({ modelsDir, manifest?, download?, onProgress? })`          | Downloads each missing file of one model into `<modelsDir>/<manifest id>`, checking its pinned sha256. Returns `{ dir }`. |
| `modelIsInstalled(modelsDir, manifest?)`                                | `true` when every file is present with its pinned hash                                                                    |
| `modelFolder(modelsDir, manifest?)`                                     | `<modelsDir>/<manifest id>`, such as `<modelsDir>/siglip2-base`                                                           |
| `pinnedDownload(modelsDir, { fetch? })`                                 | The default downloader. Tries each URL in order, stops on a hash mismatch, skips a file already present.                  |
| `MODEL_MANIFEST`, `TEXT_MANIFEST`, `RERANKER_MANIFEST`, `CLAP_MANIFEST` | Each model's pinned repository, revision, files, sizes and hashes. `manifest` defaults to `MODEL_MANIFEST` (SigLIP2).     |

`installSpeechModel({ modelsDir, model?, onProgress?, signal? })` downloads what is missing of a speech model, the default unless `model` names another, and checks each file's pinned sha256.

`gidx setup` installs more than these models; see [the CLI](cli.md#gidx-setup) for every piece. For the default image, text and audio models, call `setupModel` once per manifest, and `installSpeechModel` for speech.

```ts
import {
  CLAP_MANIFEST,
  TEXT_MANIFEST,
  installSpeechModel,
  loadClap,
  loadSiglip2,
  loadSpeech,
  loadTextModel,
  openIndex,
  setupModel,
} from "@clockgrove/groveindex";

const modelsDir = ".models";
for (const manifest of [undefined, TEXT_MANIFEST, CLAP_MANIFEST]) {
  await setupModel({ modelsDir, ...(manifest && { manifest }) });
}
await installSpeechModel({ modelsDir });
const index = await openIndex({
  backend: "local",
  dir: ".index",
  collection: "media",
  embedder: await loadSiglip2(modelsDir),
  spaces: [await loadTextModel(modelsDir), await loadClap(modelsDir)],
  transcriber: await loadSpeech("parakeet-tdt-0.6b-v3", modelsDir),
  fields: {},
});
```

Pass your own `download` (a `Download`: `(file: PinnedDownload) => Promise<string>`) to fetch through a proxy or cache.

## Stores

| Export                                           | What it does                                                                                |
| ------------------------------------------------ | ------------------------------------------------------------------------------------------- |
| `openStore(spec, { embedder, spaces?, fields })` | Opens a store: `{ memory: true }`, `{ dir }`, or `{ uri, options?, credentialsEnv?, env? }` |
| `MemoryStore`                                    | An exact in-memory store, for tests and tiny collections                                    |
| `checkFields(fields)`                            | Returns the declaration, or `invalid_input` for a bad name or type                          |

An object-store `uri` is `s3://bucket/prefix` or `file://`; any other scheme is `store_settings_invalid`. `options` takes `endpoint` and `region`. `credentialsEnv` maps each credential field, `accessKeyId`, `secretAccessKey` and optional `sessionToken`, to the name of an environment variable, never a value. A missing field is `store_settings_invalid`, and an unset variable `credential_missing`. A store is never opened with credentials it finds on the machine by itself.

### List collections

`listCollections(store)` lists the collections in a store, sorted by name, without opening an index or loading a model. `store` is a store spec (`{ dir }`, a `file://` or `s3://` `uri` with `options`, `credentialsEnv` and `env` as above, including an S3-compatible store such as Cloudflare R2 through `options.endpoint`) or an open `Store`, `{ memory: true }` included. Each entry is `{ name, spaces, documents, builtFrom }`:

- `spaces` are the store's recorded embedders, `{ id, revision, dimension, retention? }`, shared by every collection in the store.
- `documents` is the count the store's sources ledger records, read without scanning rows. A store keeps one ledger per table layout (the index's embedders and fields), so the count is taken from one layout, never summed: `Index.collections()` and an open `Store` count in their own layout, what `status().documents` reports; a listing from a store spec takes, for each collection, the layout written last. `builtFrom` comes from the same layout.
- `builtFrom` is `{ head, at }`, or `null` when none is recorded.

It never writes: an empty store, or a folder that does not exist, lists `[]`. A URL that cannot be opened (an unsupported scheme, a credential variable not named) is `store_settings_invalid`, and an unset variable `credential_missing`, as in `openStore`. `Store.collections()` returns the `{ name, documents, builtFrom }` records, and `Index.collections()` the listing of the index's own store.

## Server and blob source

| Export                     | What it does                                                                                                                                                                                                                                                                                                                       |
| -------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `startServer(options)`     | Serves indexes over HTTP. Returns `{ url, fetch(request), warm(), close() }`. `warm()` loads the models, after which [waiting jobs go on](server.md#warm-up-and-health). With `listen: false` it opens no port and answers only through `fetch`. See [Access](access.md) for `api.entry` and [HTTP server](server.md) for options. |
| `openBlobSource(settings)` | Async. A read-only content-addressed source, opened through [GroveStore](https://github.com/clockgrove/grovestore): `read(sha256)` returns `{ found: true, bytes }`, `{ found: false, reason: "missing" \| "refused" }` or `{ found: false, reason: "mismatch", actual }`                                                          |
| `blobKey(sha256)`          | `sha256/<hex>`, the key a blob lives under                                                                                                                                                                                                                                                                                         |

Give `startServer` either open `indexes` or a `store` to open. The server closes the index it opens. You close any indexes you supplied. Multiple indexes must be local collections opened on the same store root. The API key selects the only tenant, `default`. The collection name defaults independently to `default`.

```ts
const server = await startServer({
  keys: [api.entry],
  store: {
    uri: "s3://bucket/indexes/photos",
    options: { endpoint: "https://s3.example.com", region: "auto" },
  },
  collection: "photos",
  host: "0.0.0.0",
  bodyLimit: 8388608,
  blobSource: { uri: "/data/media" },
});
```

`store` corresponds to `gidx serve --store`. Use `{ dir: "/data/index" }` for a folder. For S3 or R2, `options.endpoint` and `options.region` match `--store-endpoint` and `--store-region`. For this server, omitting `credentialsEnv` on an S3 store selects `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY` and, when set, `AWS_SESSION_TOKEN`. Supply `credentialsEnv` to name different variables as with `--store-credential`. The [blob source](server.md#read-media-by-hash) has its own credential mapping.

`host: "0.0.0.0"` matches bare `--host`. The default is loopback. Server `bodyLimit` (`--body-limit`) applies to the entire HTTP request body. It accepts 1 to 268435456 bytes, default 256 MiB. Larger requests fail with [`payload_too_large`](errors.md) (413).

With a `blobSource`, HTTP `put` accepts `{ id, sha256, mediaType }` in place of a document with inline media. The server reads and verifies the primary view. Only `sync` can skip this read for a hash the index already holds.

## Public image, audio and video search

| Export                                                                           | What it does                                                                                                                                                                                                                                                                    |
| -------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `searchPublic(query, { embedder?, audioEmbedder?, ffmpeg?, providers, fetch? })` | Searches providers by words and ranks the hits here: images and video posters with `embedder`, audio previews with `audioEmbedder` (an embedder of the audio–text space). The one the media kind needs is required unless `dryRun`. `ffmpeg` decodes previews that are not WAV. |
| `fusePublic(indexHits, publicHits, limit?)`                                      | One list of index and public hits by Reciprocal Rank Fusion, each tagged `source: "index"` or `"public"`                                                                                                                                                                        |
| `publicProviders({ env? })`                                                      | All five providers: Openverse, Wikimedia Commons, Unsplash, Pexels and Pixabay                                                                                                                                                                                                  |
| `openverseProvider({ env?, baseUrl? })`, `commonsProvider({ env?, apiUrl? })`    | One provider each                                                                                                                                                                                                                                                               |
| `unsplashProvider`, `pexelsProvider`, `pixabayProvider`                          | One keyed provider each, taking `{ env?, baseUrl? }`. The key is read from `env` (default `process.env`).                                                                                                                                                                       |
| `savePublic(hit, { folder, providers, fetch? })`                                 | Copies a hit into `<folder>/public/<provider>/` with its sidecar, as `gidx save-public` does (an image hit's image, an audio hit's clip, a video hit's poster), and returns `{ id, path, fields, calls }`. It does not index.                                                   |
| `LICENCES`, `SITE_LICENCES`, `isLicence`, `normaliseLicence`                     | The Creative Commons codes, the site licences (`unsplash`, `pexels`, `pixabay`) and the parser                                                                                                                                                                                  |
| `PUBLIC_USER_AGENT`, `providerFetch`                                             | For writing a provider of your own                                                                                                                                                                                                                                              |
| `PUBLIC_MEDIA`                                                                   | The media kinds: `image`, `audio` and `video`                                                                                                                                                                                                                                   |

A `PublicQuery` is `{ words, media?, example?, providers?, limit?, licences?, dryRun?, embedQuery? }`. With a paid (hosted) `embedder` (or `audioEmbedder` for `audio`), `searchPublic` is `invalid_input` before any request unless `embedQuery` is set, since it would send the words, every thumbnail or preview, and the example to that embedder. `words` is required. `media` is `image` (the default), `audio` or `video`: Openverse searches images and audio, Commons images and video, the keyed providers images only; naming a provider that does not search the kind is `invalid_input`. `example` (`{ image }`, `{ audio }` or `{ vector }`) only re-ranks; `{ audio }` fits only `audio`, `{ image }` only `image` and `video`. `limit` defaults to 10. A provider that is paid or has a key is called only when `providers` names it, and a named one whose key is not set fails with `credential_missing`. `dryRun` checks the query and fills `planned` without any request or embedding.

`searchPublic` returns `{ hits, calls, providers, paidCalls, planned, plannedCalls, dryRun }`. `calls` lists every HTTP request made, with its purpose and status. `providers` lists each called provider's `paid` flag and `rules` (`cache`, `save`, `hotlink` and a `note`). `paidCalls` counts the calls to paid providers. `planned` gives, per provider, the `search` requests and the most `thumbnails` and audio `previews` a search would fetch; `plannedCalls` is their sum. Previews, thumbnails and vectors are kept for the query only.

A `PublicHit` has `provider`, `media`, `id`, `title`, `landing`, `licence` (`"unknown"` when the provider reports none it recognises), `licenceVersion?`, `licenceUrl?`, `creator?`, `attribution`, `description?`, `backlink?`, `url?` (the image, audio or video file), `thumbnail?` (for video, its poster), `preview?` (an audio hit's clip), `duration?` (seconds), `credit?` (Openverse's `made using Openverse`), `rank`, `score` and `signals`. Titles, attribution and descriptions are the provider's text: `find_public` returns them under `shared`, as data.

For video hits, `savePublic` writes the poster filename as `gidxPoster` in the sidecar. The folder source requires a matching filename for every provider and omits the marker from searchable fields when it recognizes the saved poster. If an older sidecar lacks the marker, save the hit again to restore `media` to `video`.

## Audio and video

GroveIndex reads audio, video frames, captions and speech through [GroveConvert](https://github.com/clockgrove/groveconvert), whose `@clockgrove/groveconvert/media` has the functions to do so yourself. `resolveFfmpeg({ ffmpeg?, env? })` returns the FFmpeg path GroveIndex uses: the option, `GROVEINDEX_FFMPEG`, then `PATH`, then the one `gidx setup` installed, or `null` when there is none.

## Errors and helpers

`GroveIndexError` has a stable `code`, a `message`, a `hint` that names the fix, and `details`. [Errors](errors.md) lists every code. `toBase64(bytes)` and `fromBase64(text)` convert media for examples and `put`.
