# GroveIndex

Local-first search for any media library, by words or by example, for people and agents.

GroveIndex indexes a collection of media files and ranks them by words, by an example image, or both. It runs on your machine with a pinned local model, and any app can use it. [Assetgrove](https://github.com/clockgrove/assetgrove) is a reference consumer.

Setup downloads the pinned SigLIP2 model once: 689,657,771 bytes.

GroveIndex is in development and not yet published.

## Use

An app declares its collection's fields (`string`, `number`, `strings` for a string list, `version` for a string whose `<` and `>` order as versions), and hands GroveIndex its documents through its own `Source`: each with an id, a URI, the media's path, size and modification time, text, and field values.

```ts
import { openIndex, syncSource, toBase64, ScriptedEmbedder } from "groveindex";

const index = await openIndex({
  backend: "local",
  dir: ".index", // the backend's folder; it holds the write lock and the store
  collection: "images", // the caller's key; "default" when absent
  embedder: new ScriptedEmbedder(), // or loadSiglip2(modelsDir) after setupModel({ modelsDir })
  fields: { kind: "string", widthPx: "number", tags: "strings", release: "version" },
  source, // optional: { list(), load(doc), head?(), changedSince?(commit), clean?() }
});
await syncSource(index, source);
await index.find({ words: "red lantern", where: ["widthPx>=64", "tags=night"], limit: 10 });
await index.find({
  like: [{ image: toBase64(bytes) }, { id: "lantern" }],
  filter: [{ field: "kind", op: "in", value: ["lamp"] }],
});
```

`openIndex` returns an `Index`, a contract whose every value is plain JSON. `find` ranks by words, by examples (`{ id }`, `{ uri }`, `{ image: base64 }`, `{ vector }`, one or several) or both, narrowed by `where` and `filter`. Each hit carries its `signals`, the rankings that placed it; hits carry no source path, and `localPaths(ids)` on the local backend is the one place a path appears. `rank({ ids })` orders a set by distance, most distant first. `status()` reports the collection and its freshness, `describe()` its backend, collection, embedder and fields, and `pending(request)` or `pendingSource(index, source)` counts what a sync would embed, without embedding. `findAcross([a, b], query)` ranks across several indexes and `fuseHits(lists)` fuses hit lists by Reciprocal Rank Fusion, for an app's own rankings. Under a paid embedder (`embedder.paid`), a query embeds nothing: words rank by full text and an example image's vector is found by its content hash. A changed field declaration starts a fresh index rebuilt from the source; older layouts are never read.

The collection key is the caller's and means the same on every machine; its default never depends on file paths. The backend coordinates writers: one writes at a time, and a find that refreshes from the source never waits for another writer. On the remote backend the server runs one sync per collection at a time.

`openStore` opens a store in memory, in a folder, or at an `s3://`, `gs://` or `az://` URI with credentials read from named environment variables; pass it as `store` to `openIndex`.

Model setup (`setupModel`) downloads the pinned model through the download function the caller passes, or GroveIndex's own `pinnedDownload`, which checks each file's pinned hash, falls back to the mirror when the primary host fails, and skips a file already present. `node scripts/pin-model.ts` re-pins the manifest's revision, sha256 values and byte sizes.

## Serve

`startServer` serves indexes over HTTP, and `openIndex` with the remote backend returns the same `Index` against it.

```ts
import { openIndex, startServer } from "groveindex";

const server = await startServer({ indexes: [index], port: 0 }); // key from GROVEINDEX_API_KEY
const remote = await openIndex({ backend: "remote", url: server.url, collection: "images" });
await remote.find({ words: "red lantern" });
```

`startServer({ indexes, key | keyVariable, host, port, bodyLimit })` serves each index's collection at `POST /v1/indexes/{collection}/{op}`. `key` or the environment variable `keyVariable` (default `GROVEINDEX_API_KEY`) holds the API key; `host` defaults to `127.0.0.1`, and `port` 0 picks any free port. Every request needs `Authorization: Bearer <key>`; a missing or wrong key is refused with 401 and code `unauthorized` before any work. Errors cross as `{ error: { code, message, hint, details } }` and the remote backend rethrows them as the same `GroveIndexError`; a transport failure is `remote_failed`. `describe()` on a remote index reports backend `"remote"`, and `findAcross` mixes local and remote indexes in one call.

A sync has two modes. By default the server embeds: the caller sends only the view images whose content hash the server does not already hold (`heldViews`). Given an `embedder` with the server's id and revision, the caller embeds and sends vectors, fields and text, never media. An unchanged document sends no content in either mode.

There are no accounts, quotas or TLS. Put the server behind your own TLS terminator when it leaves the machine.

## Bench

The search bench, its bars and how it measures are in [docs/bench.md](docs/bench.md).

## License

MIT. See [LICENSE](LICENSE).
