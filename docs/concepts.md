# Concepts

This page explains each idea once, in the order a newcomer meets them. [Library](library.md) has the exact types.

## The short version

```text
files, feeds, pages, pushed documents
        |
        v
views: image frames, audio windows, transcripts, text
        |
        v
embedders (local models by default)
        |
        v
index: vectors + full text

query: words or an example
        |
        v
signals, narrowed by filters (where)
        |
        v
hits, each with the place that matched
```

| Idea | In one line | More |
| --- | --- | --- |
| Document | One searchable thing: a photo, a recording, a PDF, a note | [Documents](#documents) |
| View | A part of a document that is embedded and ranked on its own: a frame, a window of sound, a passage | [Views and anchors](#views-and-anchors) |
| Anchor | Where a view lies in its document: a time span, a page, a section | [Views and anchors](#views-and-anchors) |
| Collection | A named set of documents | [Collections](#collections) |
| Field | A typed value you declare, to filter on | [Fields](#fields) |
| Embedder and space | A model that turns media or text into vectors, and the set of vectors it makes | [Spaces, embedders and transcribers](#spaces-embedders-and-transcribers) |
| Query, signal and hit | Words or an example go in; each way of ranking is a signal; a hit is a document at its best place | [How a search ranks](#how-a-search-ranks) |
| Sync | Bringing an index up to date with a source, and embedding only what changed | [Sync and freshness](#sync-and-freshness) |
| Origin | Who wrote a document: a folder, a web run, a push | [Origins](#origins) |
| Backend and store | Where the index runs and where it is kept | [Backends and stores](#backends-and-stores) |

Most readers need the sections down to [Origins](#origins). The sections under [Backends and stores](#backends-and-stores) say how an index is kept on disk, for those who run one for others.

## Documents

A document is one searchable thing: a photo, a sound file, a note. It has:

| Part | What it is |
| --- | --- |
| `id` | Your key for it, unique in its collection: any text without a NUL character. A folder file's id is its `/`-separated path. |
| `uri` | Where it lives. Hits return it. |
| `version` | An opaque string that changes whenever the content changes. A sync compares it to skip work. |
| `text` | Full-text indexed and embedded. When absent, the values of its non-number fields are used. |
| `fields` | Values of the collection's declared fields, for filtering. |
| views | The parts that get embedded (below). |

A folder file's `uri` is its `file:` address. A [server](server.md#call-it) never names a file's path in an answer: it gives the `id` as the `uri`. On the local backend, `localPaths(ids)` maps ids back to the source's paths.

## Views and anchors

A document has one or more views. Each view is embedded and ranked on its own, and a hit reports the view that matched best.

| View kind | Holds |
| --- | --- |
| `image` | Encoded image bytes. A still image has one view, `""`. |
| `audio` | Encoded audio bytes, such as one 10-second window. |
| `video` | Encoded video bytes. Only a space whose embedder takes video embeds it. |
| `transcript` | Text a transcriber heard in an audio view, with its time. |
| `generated` | A description or summary a model wrote about the source. |
| `text` | A passage of text, such as a section of a note. |

GroveIndex searches both speech and model descriptions by their words. When GroveConvert marks a segment `source: "generated"`, the hit reports `media: "generated"`. Speech reports `media: "transcript"`, even when the two share a timestamp.

Older indexes can show generated descriptions as `transcript` or `text`. If you added an affected document with `put`, keep the original with its marked segments, remove the document from the index, then call `put` with the original again. Calling `put` alone can skip an unchanged document.

A view can carry an anchor that says where in the document it lies. The hit returns it, so a caller can open the right place.

| Anchor | Means |
| --- | --- |
| `{ startS, endS }` | A time span, in seconds |
| `{ page, bbox? }` | A page, optionally a box |
| `{ section: string[] }` | A heading path |
| `{ sheet, range }` | A spreadsheet range |
| `{ slide }` | A slide number |
| `{ fragment }` | A fragment id, as in a URL |

Inside an email's attachment, any of these also carries `attachment: string[]`, the attachment names, outermost first. An attachment's text with no place of its own is `{ section: [], attachment }`.

## Collections

A collection is a named set of documents in one index, such as `"photos"` or `"notes"`. The name is yours. It means the same on every machine and never depends on a path. It is `"default"` when you give none. Several collections can live in one store folder.

## Fields

A collection declares its fields up front, each with a type:

| Type | Values | Filters |
| --- | --- | --- |
| `string` | one string | `=`, `!=`, `<`, `>`, `in` |
| `number` | one finite number | `=`, `!=`, `<`, `>`, `<=`, `>=`, `in` |
| `strings` | a list of strings | `=` in a `where` expression (`has` as a term): the list holds the value |
| `version` | one string | as `string`, but `<` and `>` compare as versions, so `"2"` < `"10"`. It holds no NUL character. |

A field name starts with a letter and holds only letters, digits and `_`. It cannot start with `vec_` or reuse a fixed column (`key`, `tree`, `id`, `uri`, `path`, `sha256`, `view`, `viewKind`, `viewAnchor`, `text`, `fields`, `provenance`, `metadata`). Besides your fields, a filter can name `id`, `uri`, `path` and `view`. The `in` operator exists only in structured terms, not in `where` expressions.

A document with an undeclared field, or a value of the wrong type, is refused with `invalid_input`. The declaration can change. Open the index with the new one:

- **An added field** has no value until a document sets it, with `put`, `patch` or a sync. Nothing is embedded again.
- **A field no longer declared** is ignored. Its values are there again when it is declared again, except on documents written or patched in between.
- **A field declared with another type** is refused with [`invalid_input`](errors.md), which names it. Give the new field another name.

A [change of embedders](operations.md#change-the-embedder) keeps text from every origin, including documents added with `put`, `submit` and `sync`. The index embeds that text again. Client-supplied vectors do not carry over. Passage boundaries can change because the index cuts a passage again only if it is too long for the next embedder.

For pictures, sound and video, the index first uses vectors already made for the next embedder. It then looks for the bytes in the blob source, files of waiting jobs and the collection's source, in that order. Pushed documents whose media cannot be recovered appear under `missing`. Send their media again. Searches by meaning during the build need the current embedder to load.

## Spaces, embedders and transcribers

An embedder turns images, text or audio into vectors. Each embedder defines one vector space.

- The first space comes from `embedder`. It must take images and text. The default is SigLIP2 (`siglip2-base`, 768 dimensions), pinned to one revision and checked by hash.
- `spaces: [...]` adds more embedders, such as an audio embedder. Each ranks the words and the views of the kinds it takes.
- A hosted embedder can serve a space, beside the image and text one. It takes `text`, `transcript` and `generated` views and each document's text, so a transcript segment that shares no words with the query can still rank first through it. Images are embedded only in the image and text space. See [Use a hosted embedder](hosted.md) and the [library reference](library.md#embedders-and-transcribers).
- Each embedder declares its `inputs` (`image`, `text`, `audio`, `video`). A space only gets views of those kinds.
- A `transcriber` turns a changed document's recording into `transcript` views, anchored in time, which are then searchable as text. It hears the recording whole, so a word is not cut where one audio view ends and the next begins.

The default local index uses [Bekko](models.md) for text and transcripts. It embeds each passage with the document title and heading path within a 256-token window. Full-text search indexes that same context. SigLIP2 embeds images and the words used to find them. CLAP does the same for sound.

GroveIndex pins these local models and checks each download by hash.

| Model | Loader | Role | Installed by |
| --- | --- | --- | --- |
| SigLIP2 base (`siglip2-base`, 768 dimensions) | `loadSiglip2` | `embedder`: images and word queries for images | `gidx setup` |
| Bekko (`bekko-embedding-v1-a25m`, 384 dimensions) | `loadTextModel` | an entry in `spaces` for text, transcripts and word queries | `gidx setup` |
| BGE base (`bge-base-en-v1.5`, 768 dimensions, English) | none | [the words of a search](hosted.md#words-embedded-on-the-server) beside `cloudflare/baai/bge-base-en-v1.5` | the server images |
| MiniLM cross-encoder (`ms-marco-MiniLM-L-6-v2`) | `loadReranker` | `reranker` for the first ten documents | `gidx setup` |
| CLAP htsat-unfused (`clap-htsat-unfused`, 512 dimensions) | `loadClap` | an entry in `spaces`: audio and text, so words find a sound | `gidx setup` |
| Cohere Transcribe 2.0 Nano (`cohere-transcribe-2.0-nano`) | `loadSpeech` | `transcriber` for speech to `transcript` views | `gidx setup` |
| Parakeet TDT 0.6B v3 (`parakeet-tdt-0.6b-v3`, European languages) | `loadSpeech` | `transcriber`: speech to `transcript` views, one per sentence | `gidx setup --speech parakeet-tdt-0.6b-v3` |
| Whisper large-v3-turbo (`whisper-large-v3-turbo`) | `loadSpeech` | `transcriber`: speech to `transcript` views | `gidx setup --speech whisper-large-v3-turbo` |

- **`gidx` chooses the models for you.** Its default index requires Bekko, and it adds CLAP and the chosen speech model by itself once all of their files are installed. In code you pass them, as [Library](library.md#embedders-and-transcribers) shows. Without them, audio is found only by its name and fields.
- **An index belongs to its embedders.** An index made with another text model, or before an audio model was added, must be rebuilt.
- **Speech.** [Nano covers 14 languages](models.md#the-language-of-recordings) on the CPU. Choose Parakeet for other European languages or Whisper for the rest. Parakeet cuts audio into speech spans with Silero VAD first, so audio with no speech yields no transcript.
- **Video.** A video's frames are image views, and its audio track goes through the same audio and speech paths.
- **Your own models.** You can pass your own embedder (with `embedAudio`) or transcriber. `ScriptedEmbedder`, `ScriptedAudioEmbedder` and `ScriptedTranscriber` are deterministic stand-ins for tests.

These rules guard cost and privacy:

- A find embeds its words in every space, a hosted one included, unless the request says `embedQuery: false` or the index or server turns it off (`embedWords: false`). An example picture or recording goes to a hosted space only with `embedQuery: true`; otherwise it is found by its content hash. Each space left out is named in `spacesLeftOut`.
- The first sync or put that writes with a hosted space embeds one fixed text in it and keeps the vector with the space's cached vectors. `pending()` counts that text while it is missing, and the sync that embeds it counts it in `embeddedTexts`. `status({ checkDrift: true })` embeds the text again and reports the cosine of the two vectors per hosted space, so a model that changed behind the same name shows as a cosine below 1.
- A transcriber marked `paid` or `leavesMachine` runs only when the sync or put names it (`transcriber: "<id>"`). Otherwise the request fails with `invalid_input` and `details.reason: "transcriber_not_named"`, before anything is written. `pending()` reports its `transcribeS` first, so you can see the work before you allow it. A recording is transcribed again when its file changes, and when a new GroveIndex reads recordings in another way. Its sound and pictures are embedded again only where they differ.

## How a search ranks

In short:

- **Words** are ranked by full text and by vectors, and the two mix by score. A name or a code follows full text; a paraphrase follows the vectors.
- **An example** (a picture or a recording) is ranked by vectors.
- **Several inputs**, such as words and an example, each make a list, and the lists fuse by rank with equal weight.
- **Filters** narrow every ranking first.

A document committed with words alone scores each passage by its keyword part alone until its vectors arrive. Missing vectors contribute no penalty. A passage that matches every telling word at its best scores 1. A reranker still reads the text. The result's `pendingVectors` counts these documents across the collection, including those whose embedding failed, and is absent when none wait.

The rest of this section is the detail, for reading a hit's `score` and `signals`.

A query's inputs are its words and each example in `like`. Each input produces one or more rankings, called signals:

| Signal | Ranks by |
| --- | --- |
| `words-image` | The words' vector against image views |
| `words-audio` | The words' vector against audio views |
| `words-video` | The words' vector against video views |
| `words-text` | The words' vector against text, transcript and generated views, including the document's own text, in each space that indexes text views |
| `words-fulltext` | Full-text match on each document's text |
| `example` | An example's vector against image and audio views |

Words bring the `words-*` signals, per space where a space applies. An example brings an `example` signal in each space it has a vector in. Vector signals also name their `space`, and an example signal names the example's position in `like`.

The words' signals mix by their scores into one list:

- Each telling word and quoted phrase of the query has a best full-text score: what the one passage that matches it best scores for it alone. Their sum is what a passage holding every word at its best would score. A word no passage holds counts as much as the largest of the others.
- A passage's keyword part is its full-text score over that sum, at most 1. The keyword part of full text's first passage is the keyword weight of the query: near 1 when one passage holds the query's rare words, near 0 when none does.
- A passage's vector part runs from 1 at its ranking's first passage to 0 at its 100th, and is 0 below.
- When text and pictures both have results, the strongest picture match sets the weight for all calibrated image and video rankings. Each passage keeps its own vector part, multiplied by that weight. The strongest weighted visual part across spaces counts.
- To tell a specific match from a shared subject, the index measures how closely the words match pictures in the collection. It averages their cosine similarities over a sample of up to 32 images and video frames per space, using all of them in smaller collections. The sample spans the collection even with a `where` filter. The open index reuses it until the rows change.
- If that mean exceeds the model's ordinary level (0.05 for SigLIP 2), the index subtracts half the excess from the best similarity before converting it to a match probability. Without either level the similarity stays unchanged. SigLIP 2 multiplies the match odds by `pictureOdds` (10). A custom visual embedder supplies its scale as `match` and can include `match.level`. This helps an answering note rank above screenshots that share its subject. When several pictures really do answer the question, fewer may appear in the first five.
- Text takes the remaining weight after the strongest visual match. For example, if that probability is 30%, text keeps 70% of its vector part. A document takes the higher of its weighted text and visual parts. The weaker part breaks ties when the score, keyword score and winning vector part are equal. A screenshot can match by its appearance or by the words read from it, without adding both scores together. Sound and visual rankings without a match scale have no weight alongside text. Without text, visual and sound rankings use their vector parts directly, sharing the weight equally when both are present.
- A passage scores keyword weight × keyword part + (1 − keyword weight) × vector part. A document scores the same from the best of each part over its passages, and the hit is its best single passage.
- The document each ranking puts first is always among the first ten hits, so hits are not strictly in score order. `minScore` is a filter on the score: it leaves out the hits below it and keeps the order of the rest.

So a query for a name or a code follows full text, a paraphrase follows the vectors, and words that describe a picture bring pictures first only when the picture model finds a match. A query of one word follows full text whenever a passage holds the word: the documents that hold it come first.

These scores are anchored in one index, so a search merged across several indexes fuses their lists by rank.

An example's signals fuse by Reciprocal Rank Fusion (k = 60) into one list per input. When a query has more than one input, the lists of its inputs fuse by Reciprocal Rank Fusion (k = 60) with equal weight, so each input counts the same however many signals it brings. An input with no matches still has an empty list and contributes nothing to any score. With one input, fusion ends there.

A search keeps this order unless the index has a [reranker](models.md#reranking). Each local model (MiniLM or ModernBERT) reads the query beside up to three passages of each of the first ten documents, as plain text after their title and headings. Each document's best passage becomes the hit. The documents are then ordered by Reciprocal Rank Fusion (k = 60) of the reranker's order and the search's, before the limit is applied. A [hosted reranker](models.md#hosted-rerankers) reads the first 20 documents, up to four passages of each in the same form, and its own order replaces the search's; it also runs beside hosted spaces. An explicit local reranker is refused beside a hosted embedder or space. Either reads text, transcripts and generated passages only: a picture or sound keeps the place the search gave it, and the documents with passages share the other places. Queries with examples and merged searches across indexes bypass reranking, and so do pages past the documents it reads. A hosted reranker is not asked in `mode: "keyword"`. The final `rank` reflects the returned order. The original `score` and `signals` still explain fusion, so sorting again by score can undo reranking.

When a local `find` runs just one ranking, each hit keeps that ranking's raw `score`. With words alone and several rankings, the score is the mix's, from 0 to 1. With one example and several rankings, it is Σ 1/(60 + rank) over the signals that placed the hit. With several inputs, it is Σ 1/(60 + rank) over the per-input lists that placed the hit, using its rank in each list. A hit's `signals` list every ranking that placed it: the signal, its space, the example's position, the rank and the score.

Each ranking first reads its best passages: four times the limit, at least 100. A document counts once in a ranking however many of its passages match. When those passages hold fewer different documents than the page needs (the hits before it and on it, and one more to tell whether there is a next page), the ranking reads twice as many, and again, until it holds enough documents or has no more matches, up to 10,000 passages per ranking. Past that bound a ranking stops, and paging can end before every matching document. A search whose first passages already hold enough documents reads nothing more. Passages with the same full-text score come in the order of their collection, path and view, however many there are, so no page repeats or skips one. When more score the same than fit, the search reads the names of those too. The documents in each ranking's first 100 passages come first, in an order that does not depend on the limit or the page. Documents that only a deeper read finds follow them in their own order, so their scores need not fall below those before them.

In full text, words in quotes are a phrase: a match holds them next to each other, in that order, ignoring case. The query's other words then raise its score. Quotes narrow the full-text signal alone, so in the default mode another signal can still bring in a document without the phrase. Use `mode: "keyword"` for documents that hold it. Other punctuation is ignored.

Full text splits words by language and at punctuation, so it finds words in Chinese, Japanese and Thai, which are written without spaces, and "song" finds `song.mp3`. A Korean word is found as it stands between spaces, with its particle. Full text matches forms of English words, such as "lanterns" and "lantern", and ignores accents on Latin letters. Common words of the search's own language, such as "the" or "der", count only in a search made of nothing else, or in quotes. GroveIndex knows them in English, Danish, Dutch, Finnish, French, German, Hungarian, Italian, Norwegian, Portuguese, Russian, Spanish, Swedish, Arabic and Hindi, and takes a search to be in English unless at least three of its words, and more than its common English ones, are common only in another of these. Vector search works in the languages its [model](models.md) knows.

For a query with examples, the original signal ranks determine which view a hit reports. If full text locates the words in a text, transcript or generated view and ranks the document at least as high as any other signal, the hit keeps that view and its anchor, even when an example lifts the document.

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

`gidx find` prints ``note: the index is stale; run `gidx index`.`` when an index is not fresh and was built from a folder (it has a build head), or holds documents a folder, feed or web run wrote before that run finished (`fromSource` in `find`'s `indexes`). An index filled only by `put`, and the answer to a filtered key or token, get no note.

## Origins

Each document records where it came from:

| Origin | Written by |
| --- | --- |
| `"push"` | `put` |
| `"folder"` | `gidx index` and `folderSource` |
| `"web"` | `gidx index --url-file` or `--sitemap`, and `webSource` |
| your own string | a `Source` with an `origin` |
| `"source"` | a `Source` without one |

A sync of one origin never removes another origin's documents. An id that another origin holds is refused with `conflict`. A rebuild keeps other origins' documents unless the embedders changed or the tables that hold them are damaged. A web page is one document: its markdown in `text` views anchored by section, and its screenshot tiles as image views ([web pages](cli.md#index-web-pages)). A [capture service](cli.md#capture-pages-with-a-service) can take the pages in place of the local browser.

Hits carry their `provenance`: `origin`, and for pushed documents `via`, `sourceUri`, `retrievedAt`, `pushedAt` and the MCP `client`.

## Backends and stores

`openIndex` returns an `Index` from one of two backends. Every value it takes and returns is plain JSON, so the two behave the same.

- **`local`** runs in your process. Its `dir` holds, by default, a LanceDB store. `store` can point elsewhere: `{ memory: true }` or `{ dir }`, a folder that can keep a [copy of itself in a bucket](operations.md#a-copy-in-a-bucket).
- **`server`** talks to a GroveIndex server over HTTP. See [HTTP server](server.md).

Programs that share an index folder commit one at a time. Each records its save in the folder's [ledger](#the-ingest-ledger) first, converts and embeds it, and takes its turn only for the commit. So a save, a patch or a removal never waits while another document is converted, transcribed or embedded. Saves that one program's callers make at the same time, such as the requests a server gets, share a commit, and each caller gets its own result or its own error. Within each collection, one program at a time prepares the documents of [ingest jobs](library.md#ingest-jobs). A save that waits longer than `lockTimeoutMs` (60 seconds by default) for its turn is taken back and fails with `store_locked`. If the program whose turn it is gets killed, the next one goes on at once and finishes what it left. The index folder must be on a disk attached to the machine, not a network drive.

### Tables

An index keeps one documents table for each set of embedders. It holds a row for each searchable part of a document, a row for the document itself, a row for the embedders and a row for each collection's build record. A save, a replacement or a removal is one commit on that table, with the parts a document no longer has leaving in the same commit, so a reader sees all of a save or none of it. A save that fails part way changes nothing. The key column is declared as the table's primary key.

The cache of vectors is a table of its own. The vendor jobs and the ingest jobs are in the [ledger](#the-ingest-ledger).

### LanceDB indexes

A submitted row can have words before it has vectors. In each space, vector searches skip rows with no vector and those rows do not count towards building that space’s vector index. During a backlog, each batch costs an extra words commit. Upkeep merges small files of words-only rows as usual. LanceDB accepts just the key and vector columns for the update. Sending whole rows would write each waiting document twice, including its text and full-text entry.

The full-text index and a B-tree on each of these columns are built by the first write to a table.

| Table | Columns |
| --- | --- |
| Documents | `tree`, `key`, `id`, `uri`, `path`, `sha256`, `viewKind`, the kind of row, the origin |
| Cached vectors | `embedder`, `sha256` |

A source lookup combines the collection (`tree`) and path. A cache lookup combines the collection, embedder and content hash, then selects the requested view. The same content in two collections is embedded once for each. A cache lookup also scans the entries its index does not cover yet, at most a quarter of those it covers or 1,000. A batch that changes documents or sources also updates the B-trees and the full-text index. This includes a sync that updates only a source version while the content stays the same.

A space's vectors are compared one by one until it holds 10,000 of them. The next batch written then builds a vector index, one for each space, which keeps a few bits of each vector and so stays small in [LanceDB's cache](operations.md). A search reads all of it, with or without a filter, and compares the best rows again by their whole vectors. You can count on true scores. The index only estimates which rows are the best, so the rows can differ from comparing every vector: ones that are almost equally near may change places, and now and then a nearer row is missing. The [store bench](bench.md#vector-index) has the numbers and settings. Some rows are compared outside the index:

- Rows the index does not cover yet, so a new document is found at once. The upkeep adds them, once more than 500 wait, or 0.5% of the table's rows where that is more.
- The rows of a search filtered to named ids or hashes.

LanceDB writes a new version of a table for each change. The saves that wait are committed together as one new version, up to 64 documents at a time and fewer when they are large, and a `put` of the calling program goes first. Upkeep deletes versions replaced more than 2 minutes ago once their readers have finished. After a failure or restart it also deletes files that no version names, giving waiting saves a turn between tables.

In the documents table, each background step holds the step lock for one update. It moves at most 8,192 live rows to a new file. A waiting save gets the lock between steps. First come the files recorded by a [removal](privacy.md#removed-documents) due for erasure. Then upkeep splits files larger than 8,192 rows and merges small files, taking the smallest first and as many as fit. A file is small when fewer than 4,096 live rows remain. Once caught up, the table has at most one small file.

Upkeep checks for splits and merges before indexing, at a scheduled look when the table is quiet, and as soon as more than 64 small files accumulate. Searches compare moved rows just like newly saved rows. A move can add at most 8,192 rows to the usual allowance above. When the allowance is exceeded, a separate process brings the indexes up to date alongside saves. An explicit `optimize()` holds the step lock while LanceDB compacts the documents table. The vector cache accepts appends during compaction.

[Removed documents](privacy.md#removed-documents) says when every copy is gone.

### What saved means

A `put`, `patch`, `remove` or `sync` is answered once its change is kept. A job is answered once its record and the documents sent with it are, and is `committed` once their rows are.

- **In a folder**, kept means forced to the disk, so a power cut right after the answer loses nothing. This was checked on Linux, by tracing the sync calls. It relies on the disk: one that reports data as written before it is can still lose it. The folder is the only copy, so [back it up](operations.md#back-up-and-restore).
- **With `savedInCopy`**, kept means that the [copy in the bucket](operations.md#a-disk-that-does-not-outlive-the-server) has it too.
- **In memory**, nothing outlives the process.

A write that got no answer may be kept or not. Send it again: the same content is written once. In a folder, every program that has the index open finds a saved document at its next search, without opening the index again. [Commits to a folder](bench.md#commits-to-a-folder) says what forcing data to the disk costs.

### The ingest ledger

The ledger is the file `ledger.db` in the index folder. It holds one row for each save, removal and document of an [ingest job](library.md#ingest-jobs), with its state and its number in the order of writes. Every write is recorded there, and forced to the disk, before the index changes. One program holds the collection’s prepare lock and runs two passes for `submit`. Each takes the step lock to select work and again to commit. A caller’s `put` goes first, then words, then vectors.

The words pass converts up to 64 documents in submission order, fewer for large documents. If more wait, it publishes searchable rows immediately. Otherwise it gives the model until the first vector group is due and publishes completed documents with their vectors. The ledger counts the rest as `wordsOnly`. Converted text stays in the rows. Media waits in parts under `queue/` until completion or removal.

The vectors pass reads the text, title and headings back from the rows, newest submissions first at each take. While submissions outpace embedding, the oldest keep words only. The cache keeps hosted answers as they arrive and other vectors in groups of about two seconds of work. The pass commits after at most two groups. A restart resumes from the ledger and reuses cached vectors. The writer checks keys and write numbers under the step lock and updates only matching rows, preserving patches across compaction and leaving removed or replaced documents alone. An ended job expires 30 days after it was sent. If a document still has words alone, the ledger keeps its identity and write number until it is sent again or removed.

### Index format

The first write to an empty LanceDB store creates a one-row `index_format` table at the store root, shared by all collections. Each write records the GroveIndex and LanceDB versions that wrote the index. The format version determines whether the index is readable.

`index.status()` reports the record in `format`, and `gidx status` shows the same values.

| Field | Meaning |
| --- | --- |
| `formatVersion` | The index format. GroveIndex reads format 5. |
| `groveIndexVersion` | The last writer's GroveIndex version. |
| `lanceVersion` | The last writer's `@lancedb/lancedb` version. |

An empty store has no record until its first write. An existing index with a missing, invalid or unsupported record refuses reads and writes with [`index_format_unsupported`](errors.md) (HTTP 409). When the record holds another format, the error names both.

## Versions

GroveIndex follows [semantic versioning](https://semver.org). What works keeps working until the next major version, for:

- the methods, options, results and error codes of the index and the client, as [Library](library.md) describes them;
- the [HTTP API](server.md#the-v1-contract) under `/v1`;
- the [command line](cli.md);
- the [MCP tools](mcp.md#tools).

A minor release may add fields, options and error codes, so accept the ones you do not know.

The promise leaves out the helper functions and constants: model manifests, vector maths, hashing, downloads and rank fusion.

A client and a server of the same major version work together across minor versions with one exception. When [`findAcross`](library.md#search-across-indexes) sends `skipWordEmbedding` for a word search with mixed `embedWords` defaults, a server released before that option rejects the request with `invalid_input`. See [the v1 contract](server.md#the-v1-contract).

A release never shows an index it cannot read as empty. It stops with `index_format_unsupported`. Then delete the index, `<folder>/.gidx`, and run `gidx index` again.

A release opens every index written by an earlier release of the same major version, with the same models. A default model can change in a minor release: the release's notes then say so, and the index must be rebuilt. When a release changes how an index is stored, it raises the format version, and the release before it already reads that format. So [two releases in a row can share an index](operations.md#two-releases-on-one-index), and an older one refuses it, even in a server that is already running.
