# Concepts

This page explains each idea once. The [library reference](library.md) has the exact types.

## Documents

A document is one searchable thing: a photo, a sound file, a note. It has:

| Part      | What it is                                                                                   |
| --------- | -------------------------------------------------------------------------------------------- |
| `id`      | Your key for it, unique in its collection. A folder file's id is its `/`-separated path.     |
| `uri`     | Where it lives. Hits return it.                                                              |
| `version` | An opaque string that changes whenever the content changes. A sync compares it to skip work. |
| `text`    | Full-text indexed and embedded. When absent, the values of its non-number fields are used.   |
| `fields`  | Values of the collection's declared fields, for filtering.                                   |
| views     | The parts that get embedded (below).                                                         |

A hit never carries a file path. On the local backend, `localPaths(ids)` maps ids back to the source's paths.

## Views and anchors

A document has one or more views. Each view is embedded and ranked on its own, and a hit reports the view that matched best.

| View kind    | Holds                                                                   |
| ------------ | ----------------------------------------------------------------------- |
| `image`      | Encoded image bytes. A still image has one view, `""`.                  |
| `audio`      | Encoded audio bytes, such as one 10-second window.                      |
| `video`      | Encoded video bytes. Only a space whose embedder takes video embeds it. |
| `transcript` | Text a transcriber heard in an audio view, with its time.               |
| `text`       | A passage of text, such as a section of a note.                         |

A view can carry an anchor that says where in the document it lies. The hit returns it, so a caller can open the right place.

| Anchor                  | Means                      |
| ----------------------- | -------------------------- |
| `{ startS, endS }`      | A time span, in seconds    |
| `{ page, bbox? }`       | A page, optionally a box   |
| `{ section: string[] }` | A heading path             |
| `{ sheet, range }`      | A spreadsheet range        |
| `{ slide }`             | A slide number             |
| `{ fragment }`          | A fragment id, as in a URL |

Inside an email's attachment, any of these also carries `attachment: string[]`, the attachment names, outermost first. An attachment's text with no place of its own is `{ section: [], attachment }`.

## Fields

A collection declares its fields up front, each with a type:

| Type      | Values            | Filters                                                                 |
| --------- | ----------------- | ----------------------------------------------------------------------- |
| `string`  | one string        | `=`, `!=`, `<`, `>`, `in`                                               |
| `number`  | one finite number | `=`, `!=`, `<`, `>`, `<=`, `>=`, `in`                                   |
| `strings` | a list of strings | `=` in a `where` expression (`has` as a term): the list holds the value |
| `version` | one string        | as `string`, but `<` and `>` compare as versions, so `"2"` < `"10"`     |

A field name starts with a letter and holds only letters, digits and `_`. It cannot start with `vec_` or reuse a fixed column (`key`, `tree`, `id`, `uri`, `path`, `sha256`, `view`, `viewKind`, `viewAnchor`, `text`, `fields`, `provenance`, `metadata`). Besides your fields, a filter can name `id`, `uri`, `path` and `view`. The `in` operator exists only in structured terms, not in `where` expressions.

A document with an undeclared field, or a value of the wrong type, is refused with `invalid_input`. The declaration can change. Open the index with the new one:

- **An added field** has no value until a document sets it, with `put`, `patch` or a sync. Nothing is embedded again.
- **A field no longer declared** is ignored. Its values are there again when it is declared again, except on documents written or patched in between.
- **A field declared with another type** is refused with [`invalid_input`](errors.md), which names it. Give the new field another name.

Other embedders need the documents again: `sync({ …, rebuild: true })`. Documents added with `put` are not carried over, so put them again.

## Collections

A collection is a named set of documents in one index, such as `"photos"` or `"notes"`. The name is yours. It means the same on every machine and never depends on a path. It is `"default"` when you give none. Several collections can live in one store folder.

## Spaces, embedders and transcribers

An embedder turns images, text or audio into vectors. Each embedder defines one vector space.

- The first space comes from `embedder`. It must take images and text. The default is SigLIP2 (`siglip2-base`, 768 dimensions), pinned to one revision and checked by hash.
- `spaces: [...]` adds more embedders, such as an audio embedder. Each ranks the words and the views of the kinds it takes.
- A hosted embedder can serve a space, beside the image and text one. It takes `text` and `transcript` views and each document's text, so a transcript segment that shares no words with the query can still rank first through it. Images are embedded only in the image and text space. See [Use a hosted embedder](hosted.md) and the [library reference](library.md#embedders-and-transcribers).
- Each embedder declares its `inputs` (`image`, `text`, `audio`, `video`). A space only gets views of those kinds.
- A `transcriber` turns a changed document's recording into `transcript` views, anchored in time, which are then searchable as text. It hears the recording whole, so a word is not cut where one audio view ends and the next begins.

The default local index uses [Bekko](models.md) for text and transcripts. It embeds each passage with the document title and heading path within a 256-token window. Full-text search indexes that same context. SigLIP2 embeds images and the words used to find them. CLAP does the same for sound.

GroveIndex pins these local models and checks each download by hash.

| Model                                                             | Loader          | Role                                                                                                      | Installed by                                 |
| ----------------------------------------------------------------- | --------------- | --------------------------------------------------------------------------------------------------------- | -------------------------------------------- |
| SigLIP2 base (`siglip2-base`, 768 dimensions)                     | `loadSiglip2`   | `embedder`: images and word queries for images                                                            | `gidx setup`                                 |
| Bekko (`bekko-embedding-v1-a25m`, 384 dimensions)                 | `loadTextModel` | an entry in `spaces` for text, transcripts and word queries                                               | `gidx setup`                                 |
| BGE base (`bge-base-en-v1.5`, 768 dimensions, English)            | none            | [the words of a search](hosted.md#words-embedded-on-the-server) beside `cloudflare/baai/bge-base-en-v1.5` | the server images                            |
| MiniLM cross-encoder (`ms-marco-MiniLM-L-6-v2`)                   | `loadReranker`  | `reranker` for the first ten fused hits                                                                   | `gidx setup`                                 |
| CLAP htsat-unfused (`clap-htsat-unfused`, 512 dimensions)         | `loadClap`      | an entry in `spaces`: audio and text, so words find a sound                                               | `gidx setup`                                 |
| Parakeet TDT 0.6B v3 (`parakeet-tdt-0.6b-v3`, European languages) | `loadSpeech`    | `transcriber`: speech to `transcript` views, one per sentence                                             | `gidx setup`                                 |
| Whisper large-v3-turbo (`whisper-large-v3-turbo`)                 | `loadSpeech`    | `transcriber`: speech to `transcript` views                                                               | `gidx setup --speech whisper-large-v3-turbo` |

The default `gidx` index requires Bekko. An index made with another text model must be rebuilt. `gidx` adds CLAP and the chosen speech model by itself once all of their files are installed. In code you pass them, as the [library reference](library.md#embedders-and-transcribers) shows. Without them, audio is found only by its name and fields. [Recordings are taken to be in English](models.md#the-language-of-recordings), or another European language, unless you choose Whisper, which transcribes in the collection's `language` or detects each recording's. Parakeet cuts audio into speech spans with Silero VAD first, so audio with no speech yields no transcript. A video's frames are image views and its audio track goes through the same audio and speech paths. An index built before an audio model was added has different embedders, so it needs a rebuild. You can also pass your own embedder (with `embedAudio`) or transcriber. `ScriptedEmbedder`, `ScriptedAudioEmbedder` and `ScriptedTranscriber` are deterministic stand-ins for tests.

Two flags guard cost and privacy:

- A find embeds its words in every space, a hosted one included, unless the request says `embedQuery: false` or the index or server turns it off (`embedWords: false`). An example picture or recording goes to a hosted space only with `embedQuery: true`; otherwise it is found by its content hash. Each space left out is named in `spacesLeftOut`.
- The first sync or put that writes with a hosted space embeds one fixed text in it and keeps the vector with the space's cached vectors. `pending()` counts that text while it is missing, and the sync that embeds it counts it in `embeddedTexts`. `status({ checkDrift: true })` embeds the text again and reports the cosine of the two vectors per hosted space, so a model that changed behind the same name shows as a cosine below 1.
- A transcriber marked `paid` or `leavesMachine` runs only when the sync or put names it (`transcriber: "<id>"`). Otherwise the request fails with `invalid_input` and `details.reason: "transcriber_not_named"`, before anything is written. `pending()` reports its `transcribeS` first, so you can see the work before you allow it.

## How a search ranks

A query's inputs are its words and each example in `like`. Each input produces one or more rankings, called signals:

| Signal           | Ranks by                                                                                                                      |
| ---------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `words-image`    | The words' vector against image views                                                                                         |
| `words-audio`    | The words' vector against audio views                                                                                         |
| `words-text`     | The words' vector against text and transcript views, including the document's own text, in each space that indexes text views |
| `words-fulltext` | Full-text match on each document's text                                                                                       |
| `example`        | An example's vector against image and audio views                                                                             |

Words bring the four `words-*` signals, per space where a space applies. An example brings an `example` signal in each space it has a vector in. Vector signals also name their `space`, and an example signal names the example's position in `like`.

The words' signals mix by their scores into one list:

- Each telling word and quoted phrase of the query has a best full-text score: what the one passage that matches it best scores for it alone. Their sum is what a passage holding every word at its best would score. A word no passage holds counts as much as the largest of the others.
- A passage's keyword part is its full-text score over that sum, at most 1. The keyword part of full text's first passage is the keyword weight of the query: near 1 when one passage holds the query's rare words, near 0 when none does.
- A passage's vector part runs from 1 at its ranking's first passage to 0 at its 100th, and is 0 below.
- The vector rankings share what the keyword weight leaves. Image views take the probability SigLIP 2 gives that the words match its first image, with the odds multiplied by `pictureOdds` (10), and text views take the rest. A picture embedder of your own states this scale as its `match`. Sound, and a picture embedder without `match`, has no share while a text ranking has passages, since nothing says how its scores compare with text; without text it ranks as the vectors do.
- A passage scores keyword weight × keyword part + (1 − keyword weight) × vector part. A document scores the same from the best of each part over its passages, and the hit is its best single passage.
- The document each ranking puts first is always among the first ten hits, so hits are not strictly in score order. `minScore` is a filter on the score: it leaves out the hits below it and keeps the order of the rest.

So a query for a name or a code follows full text, a paraphrase follows the vectors, and words that describe a picture bring pictures first only when the picture model finds a match. A query of one word follows full text whenever a passage holds the word: the documents that hold it come first.

These scores are anchored in one index, so a search merged across several indexes fuses their lists by rank.

An example's signals fuse by Reciprocal Rank Fusion (k = 60) into one list per input. When a query has more than one input, the lists of its inputs fuse by Reciprocal Rank Fusion (k = 60) with equal weight, so each input counts the same however many signals it brings. An input with no matches still has an empty list and contributes nothing to any score. With one input, fusion ends there.

For a words-only search on a single default local index, the MiniLM cross-encoder reads the query alongside the original text of each of the first ten distinct hits. It reorders those hits before applying the requested limit. Ties keep their fused order. A [hosted reranker](models.md#hosted-rerankers) reads the first 20 documents, up to four passages of each, and the best passage becomes the hit; it also runs beside hosted spaces. Queries with examples, hosted spaces (for the local model), merged searches across indexes and searches with no text or transcript in the first ten hits bypass reranking. The final `rank` reflects the returned order. The original `score` and `signals` still explain fusion, so sorting again by score can undo reranking.

When a local `find` runs just one ranking, each hit keeps that ranking's raw `score`. With words alone and several rankings, the score is the mix's, from 0 to 1. With one example and several rankings, it is Σ 1/(60 + rank) over the signals that placed the hit. With several inputs, it is Σ 1/(60 + rank) over the per-input lists that placed the hit, using its rank in each list. A hit's `signals` list every ranking that placed it: the signal, its space, the example's position, the rank and the score.

Each ranking first reads its best passages: four times the limit, at least 100. A document counts once in a ranking however many of its passages match. When those passages hold fewer different documents than the page needs (the hits before it and on it, and one more to tell whether there is a next page), the ranking reads twice as many, and again, until it holds enough documents or has no more matches, up to 10,000 passages per ranking. Past that bound a ranking stops, and paging can end before every matching document. A search whose first passages already hold enough documents reads nothing more. The documents in each ranking's first 100 passages come first, in an order that does not depend on the limit or the page. Documents that only a deeper read finds follow them in their own order, so their scores need not fall below those before them.

In full text, words in quotes are a phrase: a match holds them next to each other, in that order, ignoring case. The query's other words then raise its score. Quotes narrow the full-text signal alone, so in the default mode another signal can still bring in a document without the phrase. Use `mode: "keyword"` for documents that hold it. Other punctuation is ignored.

Full text splits words by language and at punctuation, so it finds words in Chinese, Japanese and Thai, which are written without spaces, and "song" finds `song.mp3`. A Korean word is found as it stands between spaces, with its particle. Full text matches forms of English words, such as "lanterns" and "lantern", and ignores accents on Latin letters. Common words of the search's own language, such as "the" or "der", count only in a search made of nothing else, or in quotes. GroveIndex knows them in English, Danish, Dutch, Finnish, French, German, Hungarian, Italian, Norwegian, Portuguese, Russian, Spanish, Swedish, Arabic and Hindi, and takes a search to be in English unless at least three of its words, and more than its common English ones, are common only in another of these. Vector search works in the languages its [model](models.md) knows.

For a query with examples, the original signal ranks determine which view a hit reports. If full text locates the words in a text or transcript view and ranks the document at least as high as any other signal, the hit keeps that view and its anchor, even when an example lifts the document.

Filters (`where` and `filter`) narrow every ranking before fusion. The default limit is 20 hits, or 10 when each brings its [context](#context).

### Passages

A hit is a document, shown at the place that matched best: its `view`, `anchor` and `text`. A long document can match in several places. Ask for `passages`, from 1 to 20, and each hit also lists them, each with its own `view`, `media`, `anchor`, `text` and `score`. The hit's own place comes first and the others follow, best first. A passage's score orders the passages of one document. It does not compare with another document's, or with the hit's score. An image or sound that matched is a passage without `text`. Without words or examples a hit lists only its own place.

### Context

A search matches a short passage, and the answer often stands beside it or elsewhere in the same document. Ask for `context`, a number of characters, and each hit returns more of its document's text: its five best passages, as many as fit, then each widened to the page, slide, sheet or section it lies in. A passage without one of these, such as a transcript's, is widened to its neighbours. Nothing is returned twice, and the pieces come in reading order.

Each piece is `{ text, offset }`, where `offset` is its place in the document's whole text, so [`get`](library.md#find) can read on from there. The hit's own `view`, `anchor` and `text` still say what matched. A picture is given the text of its page or slide, and a sound what is said at its time.

An MCP `find` returns up to 8,000 characters of context for each hit unless it asks for another number. The library, the server and `gidx find` return none unless asked. The [document bench](bench.md#text-returned-with-a-hit) compares the limits.

## Sync and freshness

You do not hand GroveIndex every document on every run. A sync works in two steps:

1. The caller lists its documents: ids, versions, text and fields, no media.
2. The index compares versions and answers with the ids it still `needed`. The caller loads and sends only those.

`syncSource(index, source)` runs that loop for you. Unchanged documents cost nothing. Documents missing from the source's list are removed.

An index is fresh when it was built from the source's current state. A source that reports a commit (`head()`) records it as `builtFrom.head`, and `changedSince(commit)` lets an older build count as fresh. A source that reports uncommitted changes (`clean()` returns false) is refused with `source_unclean`. When `openIndex` is given a `source`, `find` first refreshes from it. It never waits for another writer; when one holds the lock, the result says `fresh: false`.

An index without a source is fresh once any sync has run, unless it is given an `unchanged` check.

`gidx` and its MCP server over stdio check the indexed folder. The index is stale when a file was added, removed or renamed since the last sync, or has another size, modification time or [public sidecar](cli.md#gidx-index). The check reads no other file contents and re-indexes nothing. It covers the folder only: not feeds, not web pages, not a changed setting such as `--convert-with`. A server is never compared with a folder.

`gidx find` prints `note: the index is stale; run gidx index.` when an index is not fresh and was built from a folder (it has a build head), or holds documents a folder, feed or web run wrote before that run finished (`fromSource` in `find`'s `indexes`). An index filled only by `put`, and the answer to a filtered key or token, get no note.

## Origins

Each document records where it came from:

| Origin          | Written by                                          |
| --------------- | --------------------------------------------------- |
| `"push"`        | `put`                                               |
| `"folder"`      | `gidx index` and `folderSource`                     |
| `"web"`         | `gidx index --urls` or `--sitemap`, and `webSource` |
| your own string | a `Source` with an `origin`                         |
| `"source"`      | a `Source` without one                              |

A sync of one origin never removes another origin's documents. An id that another origin holds is refused with `conflict`. A rebuild keeps other origins' documents unless the embedders changed or the tables that hold them are damaged. A web page is one document: its markdown in `text` views anchored by section, and its screenshot tiles as image views ([web pages](cli.md#index-web-pages)). Hosted capture services are not built in; their markdown and screenshots arrive through `put`.

Hits carry their `provenance`: `origin`, and for pushed documents `via`, `sourceUri`, `retrievedAt`, `pushedAt` and the MCP `client`.

## Backends and stores

`openIndex` returns an `Index` from one of two backends. Every value it takes and returns is plain JSON, so the two behave the same.

- **`local`** runs in your process. Its `dir` holds, by default, a LanceDB store. `store` can point elsewhere: `{ memory: true }`, `{ dir }`, or an `s3://` URI with credentials read from named environment variables.
- **`server`** talks to a GroveIndex server over HTTP. See [HTTP server](server.md).

Each tenant has one write queue across its collections. Programs that share an index folder write one at a time. Each records its save in the folder's [ledger](#the-ingest-ledger) first, and then one of them at a time commits what waits. A save that waits longer than `lockTimeoutMs` (60 seconds by default) for its turn is taken back and fails with `store_locked`. If the program whose turn it is gets killed, the next one goes on at once and finishes what it left. The index folder must be on a disk attached to the machine, not a network drive. An S3 writer takes a [lease in the tenant root](recipes.md#one-writer-per-tenant). If another writer holds it, wait `details.retryAfterMs` milliseconds before retrying `store_locked`.

### Tables

In a folder, an index keeps one documents table for each set of embedders. It holds a row for each searchable part of a document, a row for the document itself, a row for the embedders and a row for each collection's build record. A save, a replacement or a removal is one commit on that table, with the parts a document no longer has leaving in the same commit, so a reader sees all of a save or none of it. A save that fails part way changes nothing. The key column is declared as the table's primary key.

In a bucket, the parts, the documents, the build records and the embedders are tables of their own, and a journal finishes a save that was cut off.

Both keep the cache of vectors, the vendor jobs, the ingest jobs and the record of removals in tables of their own.

### Tables

In a folder, an index keeps one documents table for each set of embedders. It holds a row for each searchable part of a document, a row for the document itself, a row for the embedders and a row for each collection's build record. A save, a replacement or a removal is one commit on that table, with the parts a document no longer has leaving in the same commit, so a reader sees all of a save or none of it. A save that fails part way changes nothing. The key column is declared as the table's primary key.

In a bucket, the parts, the documents, the build records and the embedders are tables of their own, and a journal finishes a save that was cut off.

Both keep the cache of vectors, the vendor jobs, the ingest jobs and the record of removals in tables of their own.

### LanceDB indexes

The full-text index and a B-tree on each of these columns are built by the first write to a table in a filesystem store. In object storage, and for the ingest jobs, the B-trees wait until the table holds 1,000 rows.

| Table                          | Columns                                                                   |
| ------------------------------ | ------------------------------------------------------------------------- |
| Documents, in a folder         | `tree`, `key`, `id`, `uri`, `path`, `sha256`, the kind of row, the origin |
| Document views, in a bucket    | `tree`, `key`, `id`, `uri`, `path`, `sha256`                              |
| Sources, in a bucket           | `tree`, `path`, `origin`                                                  |
| Cached vectors and vendor jobs | `embedder`, `sha256`                                                      |
| Ingest jobs                    | `job`, `sequence`, `id`, `state`, `open`                                  |

A source lookup combines the collection (`tree`) and path. A cache lookup combines the collection, embedder and content hash, then selects the requested view. The same content in two collections is embedded once for each. In a filesystem store, a cache lookup also scans the entries its index does not cover yet, at most a quarter of those it covers or 1,000. In a filesystem store, a batch that changes documents or sources also updates the B-trees and the full-text index. This includes a sync that updates only a source version while the content stays the same.

In object storage a write saves its rows and is then done. It updates the indexes only once enough rows wait for it, and a search reads the waiting rows one by one, so every saved document is found at once. Index work that fails or takes more than 10 minutes is dropped without losing the write, and a later write tries again.

In a filesystem store, a space's vectors are compared one by one until it holds 10,000 of them. In object storage that ends at 256, because a search would read every vector from the bucket each time. The next batch written then builds a vector index, one for each space, which a search keeps in memory while it fits in [LanceDB's cache](operations.md), unlike the column. A search whose filter and kinds keep at least half of the rows, or that has neither, reads the groups of the index nearest the question, and more of them when those do not fill the answer. That finds nearly all of the nearest rows, not all. When they keep fewer rows, or fewer than the search asks for, it compares every vector they keep, so none is missed. The [store bench](bench.md#vector-index) has the numbers and settings. Some rows are compared outside the index:

- Rows the index does not cover yet, so a new document is found at once. In a folder the upkeep adds them, once more than 10,000 wait. In object storage they are added when the table's files are merged, and once 256 wait, or 1 for every 128 the index covers if that is more, also while a job runs.
- The rows of a search filtered to named ids or hashes.

LanceDB writes a new version of a table for each change. In a folder, the saves that wait are committed together as one new version, up to 64 documents at a time, and a `put` of the calling program goes first. The upkeep merges small data files, adds the new rows to the indexes and deletes the versions replaced more than 2 minutes before. It runs beside saves and searches, and only when more than 10,000 rows are outside the text index or a removal is to be erased, so disk use follows the size of the index. A save always wins over it: an upkeep that lost to a save runs again with the saves waiting. Reads already running keep the version they started on. In object storage, the files of a table are merged after 8 writes, after more as it grows, and after 32 from about 130,000 rows. Each merge writes the table's text and scalar indexes again, so beyond that size the work per write grows with the table. Replaced versions are deleted after every 25 writes. A server answers a write to a bucket as soon as the document can be found, and does this upkeep after it; a write that comes meanwhile waits for one table at most when versions are deleted. Until the upkeep has run, a search reads the new rows without the help of the indexes, and finds the same. LanceDB leaves deleted rows in their file, so the files that held removed documents are written again without them. [Removed documents](privacy.md#removed-documents) says when every copy is gone.

### What saved means

A `put`, `patch`, `remove` or `sync` is answered once its change is kept. A job is answered once its record and the documents sent with it are, and is `committed` once their rows are.

- **In a folder**, kept means forced to the disk, so a power cut right after the answer loses nothing. This was checked on Linux, by tracing the sync calls. It relies on the disk: one that reports data as written before it is can still lose it. The folder is the only copy, so [back it up](operations.md#back-up-and-restore).
- **In a bucket**, kept means that the object storage has confirmed the objects.
- **In memory**, nothing outlives the process.

A write that got no answer may be kept or not. Send it again: the same content is written once. In a folder, every program that has the index open finds a saved document at its next search, without opening the index again. [Commits to a folder](bench.md#commits-to-a-folder) says what forcing data to the disk costs.

### What saved means

A `put`, `patch`, `remove` or `sync` is answered once its change is kept. A job is answered once its record and the documents sent with it are, and is `committed` once their rows are.

- **In a folder**, kept means forced to the disk, so a power cut right after the answer loses nothing. This was checked on Linux, by tracing the sync calls. It relies on the disk: one that reports data as written before it is can still lose it. The folder is the only copy, so [back it up](operations.md#back-up-and-restore).
- **In a bucket**, kept means that the object storage has confirmed the objects.
- **In memory**, nothing outlives the process.

A write that got no answer may be kept or not. Send it again: the same content is written once. In a folder, every program that has the index open finds a saved document at its next search, without opening the index again. [Commits to a folder](bench.md#commits-to-a-folder) says what forcing data to the disk costs.

### The ingest ledger

In a folder, the ledger is the file `ledger.db`. It holds one row for each save, removal and document of an [ingest job](library.md#ingest-jobs), with its state and its number in the order of writes. Every write is recorded there, and forced to the disk, before the index changes. The documents that were sent wait in files under `queue/` until they are committed. One step takes up to 64 waiting documents in that order, converts and embeds them, and commits them to the index together. Each document's rows carry the number of their write, so a step that runs twice changes nothing the second time, and an older write never replaces a newer one. A program that is killed leaves its rows waiting, and the next program that saves or runs jobs commits them. A job's rows are dropped 30 days after it was sent, once it has ended.

In a bucket, the `ingest` table holds one row per document of each job, with its state and its place in the order of writes. It is the queue itself, shared by the collections of the store. Workers claim documents through files under `ingest/` in the store root, so only the writer that holds the store changes tables.

A step of a job takes up to 64 documents. It reads their records, and only the state of the job's others. The results wait under `ingest/` until a commit has them, and are then deleted. A job's records are dropped 30 days after it was sent, once it has ended, when a later job ends. They stay while an earlier job is still open.

### Index format

The first write to an empty LanceDB store creates a one-row `index_format` table at the store root, shared by all collections. Each write records the GroveIndex and LanceDB versions that wrote the index. The format version determines whether the index is readable.

`index.status()` reports the record in `format`, and `gidx status` shows the same values.

| Field               | Meaning                                                                           |
| ------------------- | --------------------------------------------------------------------------------- |
| `formatVersion`     | The index format. GroveIndex reads format 4 in a folder and format 2 in a bucket. |
| `groveIndexVersion` | The last writer's GroveIndex version.                                             |
| `lanceVersion`      | The last writer's `@lancedb/lancedb` version.                                     |

An empty store has no record until its first write. An existing index with a missing, invalid or unsupported record refuses reads and writes with [`index_format_unsupported`](errors.md) (HTTP 409). When the record holds another format, the error names both: a folder index of format 2, which kept a document in several tables, or of format 3, which kept waiting work and removals in tables, is refused by a version that reads format 4.

## Versions

GroveIndex follows [semantic versioning](https://semver.org). Before 1.0 a minor release can change any part of it, and a patch release keeps a program that uses it working.

From 1.0, what works keeps working until the next major version, for:

- the methods, options, results and error codes of the index and the client, as [Library](library.md) describes them;
- the [HTTP API](server.md#the-v1-contract) under `/v1`;
- the [command line](cli.md);
- the [MCP tools](mcp.md#tools).

A minor release may add fields, options and error codes, so accept the ones you do not know.

The promise leaves out the [`Store`](library.md#writing-a-store-adapter) interface and its types, and the helper functions and constants: model manifests, vector maths, hashing, downloads and rank fusion.

A client and a server of the same major version work together whatever their minor versions, from 1.0 on. Before 1.0 they need the same minor version. See [the v1 contract](server.md#the-v1-contract).

A release never shows an index it cannot read as empty. It stops with `index_format_unsupported`. Then delete the index, `<folder>/.gidx`, and run `gidx index` again.

From 1.0, a release opens every index written by an earlier release of the same major version. When a release changes how an index is stored, it raises the format version, so an earlier release refuses the index, even in a server that is already running. Update every GroveIndex that shares a store together.
