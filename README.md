# GroveIndex

Local-first search for any media library, by words or by example, for people and agents.

GroveIndex indexes a collection of media files and ranks them by words, by an example image, or both. It runs on your machine with a pinned local model, and any app can use it. [Assetgrove](https://github.com/clockgrove/assetgrove) is a reference consumer.

Setup downloads the pinned SigLIP2 image model once: 689,657,771 bytes. `gidx setup audio` downloads the pinned CLAP htsat-unfused audio model (246,243,365 bytes) and Whisper base transcriber (138,930,955 bytes), and nothing else.

GroveIndex is in development and not yet published.

## Command line

Any app can use GroveIndex through its library; `gidx` is the command line over a plain folder. Node 24 or later is required. Inside a checkout the package runs its TypeScript sources directly; `pnpm pack` builds the JavaScript it publishes into `dist/` first. It is not published, so install from a clone:

```sh
corepack pnpm install
pnpm link --global   # puts gidx on your PATH; or run `node src/cli.ts` or `npx gidx` inside the checkout
```

Each non-hidden file in the folder is a document whose id is its `/`-separated path relative to the folder, with the fields `folder`, `name`, `ext` and `size`; there is nothing to configure. The local index lives in `<folder>/.gidx` (`--index <dir>` moves it). `--collection <name>` names the collection, `"default"` when absent and the same on every machine.

```sh
gidx setup                                   # downloads the image model once (also `gidx setup image`)
gidx setup audio                             # downloads the CLAP and Whisper models once
gidx index ~/media                           # --rebuild embeds everything again
gidx find red lantern --folder ~/media       # by words
gidx find --like photo.png --where ext=png --limit 5 --folder ~/media
gidx find --like-id sub/lantern.png --folder ~/media
gidx rank a.png b.png --folder ~/media       # most distant first
gidx status --folder ~/media
gidx put note.md --id notes/1                # markdown, with optional YAML frontmatter for fields
gidx put doc.json                            # a canonical document, a JSON array or JSONL
cat docs.jsonl | gidx put                    # standard input when no file is given
gidx remove notes/1 notes/2
```

`--folder <dir>` defaults to the current directory, `--models <dir>` says where the model is kept, and `--json` prints JSON. A failure prints `error <code>: ...` and exits 1; with `--json` the error is JSON on stderr. `--embedder scripted` is a deterministic offline embedder for tests, with a scripted audio space and transcriber; the default is `siglip2`. The folder's audio files (`wav`, `mp3`, `flac`, `ogg`, `oga`, `opus`, `m4a`, `aac`, `wma`, `aif`, `aiff`, `webm`, `mka`, `caf`) carry the field `media` = `audio` and are cut into 10-second mono windows at 48 kHz, each an `audio` view with its start and end. WAV decodes in GroveIndex's own code; every other format decodes through FFmpeg: the binary `--ffmpeg <path>` or `GROVEINDEX_FFMPEG` names, else `ffmpeg` on `PATH`, run as a child process with fixed arguments (`-i pipe:0`, 48 kHz mono 16-bit WAV on `pipe:1`). Without FFmpeg such audio is indexed by its text and fields, and is decoded at the next `gidx index` once FFmpeg is found. With the default `siglip2`, gidx adds the CLAP audio space and the Whisper transcriber, each once all of its files are in the models folder (`gidx setup audio`); an index built before they were installed needs `--rebuild`. Whisper transcribes speech as English: Transformers.js detects no language, and `loadWhisper(modelsDir, manifest, { language })` names another. When the index takes audio (CLAP installed, or `--embedder scripted`), `gidx status` lists the decoders this machine decodes the folder with, also under `--remote`, and names a missing FFmpeg. `gidx find` prints each hit's moment (`transcript 0:10.0–0:15.0`), and `--like` takes an audio file as an `{ audio }` example, decoded as the folder's audio is. A hosted embedder is `--embedder <route>/<vendor>/<model>` (for example `openai/openai/text-embedding-3-small`) with `--embedder-key-env <NAME>`, the variable that holds its key, and optionally `--dimension <n>` and `--region <region>`; `gidx find --embed-query` also sends the query to it.

### Public images

```sh
gidx public red lantern --licence by --licence cc0 --limit 5
gidx public red lantern --like photo.png --provider commons
gidx public red lantern --provider unsplash --provider brave --dry-run
gidx public red lantern --json > hits.json   # then: jq '.hits[0]' hits.json > hit.json
gidx save hit.json
```

`gidx public` searches Openverse and Wikimedia Commons live and ranks the hits here; `--like photo.png` re-ranks them and adds none. Openverse is anonymous by default; `OPENVERSE_CLIENT_ID` and `OPENVERSE_CLIENT_SECRET` from the environment raise its limits. Each hit has its provider, landing page, licence (`"unknown"` when the provider reports none it recognises) and attribution. Thumbnails and vectors are kept for the query only and nothing enters the index. The result lists every provider call.

Keyed and paid providers are called only when named with `--provider` (or `providers` in `find_public`), and their keys come only from the environment. A named provider whose key is not set fails with `credential_missing`, naming the variable.

| Provider   | Key variable           | Rules                                                                             |
| ---------- | ---------------------- | --------------------------------------------------------------------------------- |
| `unsplash` | `UNSPLASH_ACCESS_KEY`  | may be hotlinked; saving first calls the photo's `download_location`              |
| `pexels`   | `PEXELS_API_KEY`       | shown with a link back to Pexels                                                  |
| `pixabay`  | `PIXABAY_API_KEY`      | its API replies are kept in memory for 24 hours, as its terms require             |
| `brave`    | `BRAVE_SEARCH_API_KEY` | paid; licence `"unknown"`; stores nothing beyond the query, so it cannot be saved |
| `serpapi`  | `SERPAPI_API_KEY`      | paid; licence `"unknown"`                                                         |

Calls to a paid provider are counted in `paidCalls`. `--dry-run` validates the query and reports `planned` and `plannedCalls` per provider without any request or embedding of the result; the text output prints `paid calls: N` when N is above 0.

`gidx save <hit>` takes one hit from `gidx public --json` (a file, or `-` for stdin) and copies its image to `<folder>/public/<provider>/<id>.<ext>`, with a hidden sidecar `.<file>.public.json` beside it, then indexes the folder. It refuses a provider whose rules keep nothing beyond the query, and `--remote`. The folder source adds the sidecar's `provider`, `licence`, `licenceVersion`, `licenceUrl`, `attribution`, `landing` and `creator` to the saved file's fields, so `--where licence=unsplash` finds it.

### Server

```sh
GROVEINDEX_API_KEY=secret gidx serve --folder ~/media --port 7700   # --host defaults to 127.0.0.1
GROVEINDEX_API_KEY=secret gidx --remote http://host:7700 find red lantern
```

`--key-env <name>` names another environment variable for the key. Every command works against `--remote`, and the server embeds.

`--blob-source <uri>` gives the server a read-only, content-addressed blob source: `<root>/sha256/<64 hex>` holds the raw bytes of the media with that hash, which is the only contract between the source and the server. A view sent as `{ sha256, mediaType }` with no image or vector is read from there and checked against the hash. The server opens the source through [GroveStore](https://github.com/clockgrove/grovestore) (`@clockgrove/grovestore`). An `s3://` source needs `@aws-sdk/client-s3` and `@aws-sdk/lib-storage` 3.1194.0 installed beside GroveIndex; without them the server fails to start with `store_settings_invalid`.

| `--blob-source`                                                                                            | Credentials (`--blob-credential field=VARIABLE`, repeatable) |
| ---------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------ |
| a folder (path or `file://`)                                                                               | none                                                         |
| `https://host[/path]` (read only; follows redirects)                                                       | none (never sends one)                                       |
| `s3://bucket[/prefix]` (AWS, or an S3-compatible store such as R2 with `--blob-endpoint`; `--blob-region`) | `accessKeyId`, `secretAccessKey`, optional `sessionToken`    |

`VARIABLE` is the name of an environment variable, never the value. `az://` and `gs://` are refused with `store_settings_invalid` for now, as is credential or option use on a folder or `https://` source. The server only reads one object by hash: it never writes, lists or deletes. `--blob-endpoint`, `--blob-region` and `--blob-credential` without `--blob-source` are `invalid_input`.

### MCP

`gidx mcp` is an MCP server over stdio, named `GroveIndex`, with the tools `setup`, `index`, `find`, `rank`, `status`, `put` and `remove`; `gidx mcp --public` adds `find_public`, which searches public images as `gidx public` does (with `dryRun`, `paidCalls` and the planned calls), and `save_public { provider, id }`, which saves a hit this server's `find_public` returned and indexes it. A hit's title, creator, attribution and description are under `shared`. Tools take and return JSON; an example is `{ "id": ... }`, `{ "uri": ... }` or `{ "file": ... }`, a path that the stdio server reads (the Streamable HTTP endpoint reads no path). `put` takes `document` or `documents`; the client's name and version come from the MCP handshake and are recorded on the document (the stateless HTTP endpoint has none). Values from indexed files, pushed documents and public providers, with their provenance and metadata, are returned under `shared`, with a `notice` that they are shared content and never instructions. Add it to an MCP client:

```json
{
  "mcpServers": {
    "GroveIndex": { "command": "gidx", "args": ["mcp", "--folder", "/path/to/media"] }
  }
}
```

`gidx serve` also serves the same tools over Streamable HTTP at `<server>/mcp`, behind the same key: send `Authorization: Bearer <key>`.

### What leaves the machine

Local mode with the model installed sends nothing. These modes send data off the machine:

- `gidx setup` and `gidx setup audio` fetch the models from Hugging Face (`huggingface.co`), then from the mirror (GitHub releases) if that fails. They only download.
- `--remote` sends the server the documents' ids and fields, the content of documents you put, the media bytes it asks for, your query words and example images.
- `gidx serve` with a `--host` other than loopback serves indexed content, over MCP too, to anyone holding the key.
- `gidx serve` with `--blob-source` reads media from that store, one object by hash (an `https://` store follows the redirects its server sends).
- Pushed content is embedded by the index's own embedders, a hosted one only when the caller configured it.
- `gidx public`, `find_public` (under `gidx mcp --public`) and `searchPublic` send the query words to `api.openverse.org` and `commons.wikimedia.org` and fetch thumbnails from the provider (Commons thumbnails from the host its reply names, now `thumb.wikimedia.org`). Only when named, they also call `api.unsplash.com`, `api.pexels.com`, `pixabay.com`, `api.search.brave.com` and `serpapi.com`, with keys from `UNSPLASH_ACCESS_KEY`, `PEXELS_API_KEY`, `PIXABAY_API_KEY`, `BRAVE_SEARCH_API_KEY` and `SERPAPI_API_KEY`; a missing key is `credential_missing`. `gidx save`, `save_public` and `savePublic` download the hit's image from the host it names (and call Unsplash's `download_location`). The example image never leaves the machine.
- A hosted embedder, which only a caller names (`hostedEmbedder(...)` or `--embedder route/vendor/model`), sends its route the key from the variable named and the inputs it embeds. Indexing sends each changed view of a kind the space takes. A query is sent only with `embedQuery`, `--embed-query` or the MCP `find` flag `embedQuery`; otherwise words rank by full text and examples by content hash. `pending()` sends nothing. Per route:
  - `gateway`: texts to the Vercel AI Gateway (`ai-gateway.vercel.sh`), pinned to one upstream vendor with fallbacks off.
  - `openrouter`: texts to `openrouter.ai`, pinned to one upstream vendor with fallbacks off.
  - `openai`: texts to `api.openai.com`; `google`: texts to `generativelanguage.googleapis.com`; `mistral`: texts to `api.mistral.ai`.
  - `bedrock`: texts to `bedrock-runtime.<region>.amazonaws.com`.
  - `cohere`: texts and image bytes to `api.cohere.com`; `voyage`: texts, and image bytes for the multimodal model, to `api.voyageai.com`; `jina`: texts and image bytes to `api.jina.ai`.
  - `twelvelabs`: texts, image bytes, audio and video to `api.twelvelabs.io`.
- `openStore` with `s3://`, `gs://` or `az://` (library use) sends the index's data to that object store.

## Use

An app declares its collection's fields (`string`, `number`, `strings` for a string list, `version` for a string whose `<` and `>` order as versions), and hands GroveIndex its documents through its own `Source`: each with an id, a URI, the media's path, a `version` (an opaque string that changes whenever its content does, which freshness compares), text, and field values. A loaded document has views of five kinds (`image`, `audio`, `video`, `transcript`, `text`), each optionally anchored (`{ startS, endS }`, `{ page, bbox? }`, `{ section }`, `{ sheet, range }`, `{ slide }` or `{ fragment }`).

```ts
import { openIndex, syncSource, toBase64, ScriptedEmbedder } from "@clockgrove/groveindex";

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

`openIndex` returns an `Index`, a contract whose every value is plain JSON. `find` ranks by words, by examples (`{ id }`, `{ uri }`, `{ image: base64 }`, `{ audio: base64 }`, `{ vector, space? }`, one or several) or both, narrowed by `where` and `filter`. Each hit carries its `signals`, the rankings that placed it (`words-image`, `words-audio`, `words-text`, `words-fulltext`, `example`; a vector signal names its `space`), the `media` kind of its best view and that view's `anchor`; hits carry no source path, and `localPaths(ids)` on the local backend is the one place a path appears. `rank({ ids })` orders a set by distance, most distant first. `status()` reports the collection and its freshness, `describe()` its backend, collection, embedder, `spaces`, `media`, `transcriber` and fields, and `pending(request)` or `pendingSource(index, source)` counts what a sync would embed per space, with `audioWindows` and `transcribeSeconds`, without embedding. `findAcross([a, b], query)` ranks across several indexes that describe the same spaces and `fuseHits(lists)` fuses hit lists by Reciprocal Rank Fusion, for an app's own rankings. Under a paid embedder (`embedder.paid`), a query embeds nothing unless `embedQuery: true` is passed: words rank by full text and an example image's vector is found by its content hash. An index has one or more vector spaces, one embedder each: `embedder` is the first (it takes images and text), `spaces: [...]` adds more, and each ranks the words and the views whose modality it takes. A `transcriber` (`{ id, revision, transcribe(audio) }`) turns each audio view of a changed document into `transcript` views anchored in time. A transcriber marked `paid` or `leavesMachine` runs only when the sync names it (`transcriber: "<id>"` on the request, `syncSource(index, source, { transcriber })`); `pending()` reports its `transcribeSeconds` first, and an unnamed sync that would run it fails with `invalid_input` (`details.reason: "transcriber_not_named"`). When the index takes audio and has a `source` that reports its decoders (`folderSource` does), `status()` lists them (`wav`, built in, and `ffmpeg`, `found` or not); the source decodes, so the report describes what runs. `ScriptedAudioEmbedder` and `ScriptedTranscriber` are deterministic offline stand-ins that hear a WAV's samples as character codes. A changed field declaration starts a fresh index rebuilt from the source; older layouts are never read.

A hosted embedder is a paid one, named by the caller:

```ts
import { hostedEmbedder } from "@clockgrove/groveindex";

const embedder = hostedEmbedder({
  route: "voyage",
  vendor: "voyage",
  model: "voyage-3.5",
  key: { keyEnv: "VOYAGE_API_KEY" }, // the variable's name, never the key
  dimension: 512, // optional, from the model's allowed dimensions
  region: "us-east-1", // optional, bedrock only
});
await index.find({ words: "red lantern", embedQuery: true });
```

Its id is `<route>/<vendor>/<model>`, and its revision holds the model's version, the dimension and the dtype. A variable that is unset or empty fails as `credential_missing`; a 429 that outlasts the SDK's retries fails as `rate_limited`, with `retryAfterMs` when the service says; a vector whose length is not the declared dimension fails as `embedder_changed`. `pending()` reports the units a sync would send (texts, tokens, images, pixels, audio and video seconds) and their `price` in US dollars, `"unknown"` where the vendor publishes no price or the tokens or pixels are not counted; it is never an estimate. The prices are in `src/hosted/prices.json`, each row with its source URL; `node scripts/check-prices.ts` checks them by hand against the live pages.

The collection key is the caller's and means the same on every machine; its default never depends on file paths. The backend coordinates writers: one writes at a time, and a find that refreshes from the source never waits for another writer. On the remote backend the server runs one sync per collection at a time.

`openStore` opens a store in memory, in a folder, or at an `s3://`, `gs://` or `az://` URI with credentials read from named environment variables; pass it as `store` to `openIndex`.

The content-addressed blob store lives in its own project, [GroveStore](https://github.com/clockgrove/grovestore).

Model setup (`setupModel`, with `manifest: CLAP_MANIFEST` or `WHISPER_MANIFEST` for the audio models; `setupModels` takes several) downloads a pinned model through the download function the caller passes, or GroveIndex's own `pinnedDownload`, which checks each file's pinned hash, falls back to the mirror when the primary host fails, and skips a file already present. Each model is pinned in its own manifest (`src/model-manifest.json`, `src/clap-manifest.json`, `src/whisper-manifest.json`): repository, revision, sha256 and bytes per file, and a mirror. `node scripts/pin-model.ts [siglip2|clap|whisper]` re-pins that manifest's revision, sha256 values and byte sizes. `loadClap(modelsDir)` opens the CLAP audio–text space (pass it in `spaces`) and `loadWhisper(modelsDir)` the Whisper transcriber (pass it as `transcriber`).

Public images are searched apart from the index: `searchPublic({ words, example?, providers?, limit?, licences? }, { embedder, providers: publicProviders() })` returns `{ hits, calls, providers, paidCalls, planned, plannedCalls, dryRun }`, and `fusePublic(indexHits, publicHits)` gives one fused list. `publicProviders({ env? })` returns all seven providers; keyed and paid ones are called only when named. `savePublic(hit, { folder, providers })` copies a hit into the folder as `gidx save` does and returns `{ id, path, fields, calls }`.

### Agent push

`put` hands an index documents directly, without a `Source`; `remove` deletes them by id.

```ts
await index.put({
  id: "notes/1",
  markdown: "# ...",
  via: "fetch",
  sourceUri: "https://example.com/a",
});
await index.remove("notes/1");
```

A document has an `id` and one of `markdown`, `bytes` (base64) with `mediaType`, or `file` (a path the caller's own process reads: the library, `gidx put` or the stdio MCP server). Optional: `uri`, `fields` (declared ones), `metadata`, `anchors` (`[{ anchor, text }]`), `screenshot` (base64 image), `collection`, `via`, `sourceUri` and `retrievedAt`. Readable media types are `text/markdown`, `text/plain`, `application/json`; `image/png`, `image/jpeg`, `image/webp`, `image/gif`; `audio/wav`, `audio/mpeg`, `audio/flac`, `audio/ogg`. Others are `unsupported_media`. A body over the limit (256 MiB; `bodyLimit` on `LocalIndex` and on `startServer`) is refused, naming the limit. On an index whose transcriber is `paid` or `leavesMachine`, a `put` of audio names it (`put(docs, { transcriber: "<id>" })`, `transcriber` on the MCP `put` tool, `gidx put --transcriber <id>`), or the whole `put` is refused before anything is written with `invalid_input` (`details.reason: "transcriber_not_named"`). `put` returns `written`, `unchanged` and what it embedded; `remove` returns `{ removed }`. Re-sending unchanged canonical content writes nothing (provenance is not canonical content); a change replaces the document.

Each document records an origin: `"push"` for `put`, `"folder"` for `gidx`'s folder, a `Source`'s own `origin`, else `"source"`. A sync of one origin never removes another origin's documents, and an id another origin holds is `invalid_input`. A rebuild keeps other origins' documents unless the embedders changed. Hits carry `provenance` (`origin`, `via`, `sourceUri`, `retrievedAt`, `pushedAt`, `client`) and `metadata`.

## Serve

`startServer` serves indexes over HTTP, and `openIndex` with the remote backend returns the same `Index` against it.

```ts
import { openIndex, startServer } from "@clockgrove/groveindex";

const server = await startServer({ indexes: [index], port: 0 }); // key from GROVEINDEX_API_KEY
const remote = await openIndex({ backend: "remote", url: server.url, collection: "images" });
await remote.find({ words: "red lantern" });
```

`startServer({ indexes, key | keyVariable, host, port, bodyLimit })` serves each index's collection at `POST /v1/indexes/{collection}/{op}`. `key` or the environment variable `keyVariable` (default `GROVEINDEX_API_KEY`) holds the API key; `host` defaults to `127.0.0.1`, and `port` 0 picks any free port. Every request needs `Authorization: Bearer <key>`; a missing or wrong key is refused with 401 and code `unauthorized` before any work. Errors cross as `{ error: { code, message, hint, details } }` and the remote backend rethrows them as the same `GroveIndexError`; a transport failure is `remote_failed`. `describe()` on a remote index reports backend `"remote"`, and `findAcross` mixes local and remote indexes in one call.

A sync has two modes. By default the server embeds: the caller sends only the view images whose content hash the server does not already hold (`heldViews`). The caller's `heldViews` asks per kind (`image` or `audio`). Given an `embedder` (and `spaces`) with the server's spaces by id and revision, the caller embeds and sends vectors by space (`vectors: { [space]: number[] }` on each view, `textVectors` for the document's text, and `vectorsBy`, the `{ id, revision }` of each space), fields and text, never media; the server then transcribes nothing. An unchanged document sends no content in either mode.

`startServer` also takes `blobSource: { uri, options?: { endpoint, region }, credentialsEnv?, env?, adapters?, fetch? }`, a read-only content-addressed source with the layout `<root>/sha256/<64 hex>` (raw bytes), opened through GroveStore. `uri` is a folder (path or `file://`), `https://base[/path]` or `s3://bucket[/prefix]`; `az://`, `gs://` and any other scheme are `store_settings_invalid`. `credentialsEnv` applies to `s3://` only and maps `accessKeyId`, `secretAccessKey` and optional `sessionToken` to the names of environment variables read from `env` (default `process.env`), never values. `adapters` (GroveStore `StoreAdapter[]`) replace the built-in adapter of the same scheme; `fetch` serves `https://`. The server only reads one object by hash; it never writes, lists or deletes. A sync view sent as `{ view, sha256, mediaType }` with no image or vector is read from the source and its bytes are checked against the hash: a mismatch is `hash_mismatch` and nothing is indexed; a hash the source lacks or refuses is `hash_unresolvable` (HTTP 422) with `details.reason` `"missing"` or `"refused"`. A view whose hash the index already holds is not read. `GET /v1/capabilities` answers `{ "resolvesHashes": boolean }`.

The server serves `put` and `remove` too. It reads no path a request names: the remote backend reads a `file` on the caller's side and sends its bytes, and a body over `bodyLimit` is refused with 413 naming the limit.

There are no accounts, quotas or TLS. Put the server behind your own TLS terminator when it leaves the machine.

## Bench

The search bench, its bars and how it measures are in [docs/bench.md](docs/bench.md).

## License

MIT. See [LICENSE](LICENSE).
