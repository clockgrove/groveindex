# What leaves the machine

Every network request GroveIndex can make, what it carries and where it goes, and what stays on a disk after a document is removed.

With the default local models installed, GroveIndex sends nothing. Indexing, embedding and search all run in your process. Audio stays local.

Cohere Transcribe 2.0 Nano (`cohere-transcribe-2.0-nano`, 547 MB, Apache-2.0) is the default. It runs only on the CPU and covers Arabic, German, Greek, English, Spanish, French, Italian, Japanese, Korean, Dutch, Polish, Portuguese, Vietnamese and Chinese. Setup downloads only the selected speech model. The alternatives are Parakeet (673 MB, CC BY 4.0 with MIT-licensed Silero VAD) for other European languages and Whisper (3.0 GB, MIT) for the rest. See [local models](models.md#the-language-of-recordings).

```sh
gidx setup                 # the one download: models, FFmpeg and a browser, from the hosts in the first row
gidx index ~/photos        # sends nothing
gidx find red lantern --folder ~/photos   # sends nothing
```

These are the only things that send data off the machine, each only when you use it:

| When | What is sent, and where |
| --- | --- |
| `gidx setup`, the MCP `setup` tool, `setupModel` | Download requests for each baseline piece. Model files (SigLIP 2, the Bekko text encoder, the MiniLM cross-encoder, CLAP and the selected speech model): `huggingface.co` and its CDN hosts (such as `us.aws.cdn.hf.co` and `cas-bridge.xethub.hf.co`), with fallback to GitHub releases (`github.com`, `release-assets.githubusercontent.com`). GroveConvert mirrors Nano and Parakeet including Silero VAD. Whisper has no mirror. GroveIndex mirrors the other baseline models. FFmpeg: `github.com`, served by `release-assets.githubusercontent.com`, or on macOS and as a Linux fallback `ffmpeg.martin-riedl.de`. The browser: `cdn.playwright.dev`, which redirects to `storage.googleapis.com` or `playwright.download.prss.microsoft.com`. Nothing else is sent. Default local indexing after setup, including OCR and FFmpeg, sends nothing. |
| `gidx setup`, MCP `setup`, `setupBaseline`, `installCuda` | On Linux x64 with a working NVIDIA card, `gidx setup` automatically downloads about 484 MB for text and 408 MB more for pictures and sounds. These NVIDIA packages come from `files.pythonhosted.org` under `LicenseRef-NVIDIA-Proprietary`. `npm install` brings ONNX Runtime's CUDA provider. Where install scripts are off, setup downloads it from `api.nuget.org` (229 MB). Setup reuses system libraries and verified files. Skip GPU downloads with `--no-cuda` or `--no-local-models`, or pass `cuda: false` to MCP or baseline setup. CLI setup also downloads [ModernBERT](models.md#modernbert) from Hugging Face with CUDA unless you choose `--no-rerank`. Its queries and passages stay on this machine. The local probe sends nothing. NVIDIA files never come from GroveIndex releases. |
| web indexing: `gidx index --url-file` or `--sitemap`, the MCP `index` tool's `urls` or `sitemap`, `webSource` | Requests to each listed page's host: robots.txt once per host, the sitemap, and a conditional GET per page, with the User-Agent `GroveIndex/<version> (https://github.com/clockgrove/groveindex; web capture)`. During standalone local capture, the browser also loads each changed page and its resources. On the server, the built-in browser renders the parent's response offline. |
| web indexing with a capture service: `gidx index --capture-with <id>`, `webSource` with `captureWith` | The address of each page to capture goes to the service you name, which loads the page from its own machines. `context-dev` is `api.context.dev`, with your key. It is sent under the service's own retention terms, so it runs only with `--allow-retention` (`retention: "provider-terms"`). Do not list private or signed links. An address on a private network, or with a password in it, is not sent. Counting with `--dry-run` or `pendingSource` sends the service nothing. `gidx status` lists the services used and their terms. GroveIndex's own requests to each page's host are as above. |
| `gidx setup` (the browser download) | The hosts listed above. Nothing more is sent with `--channel`, `--connect` or `--cdp`. |
| `gidx setup --connect` or `--cdp` | During standalone local capture, the page URLs go to that remote browser, which loads them and returns the screenshots. The server rejects remote browser choices. |
| `--server`, the GroveIndex client | To your server: document ids, fields and text, the content of documents you put, the media bytes it asks for, query words and example images. |
| `gidx serve` with a `--host` other than loopback | Indexed content, over HTTP and MCP, to anyone holding the key. |
| `gidx serve --blob-source`, `startServer({ blobSource })` | One read per media hash from that store. An `https://` source follows the redirects its server sends, and sends no credentials. |
| `--copy`, or a `store` with a `copy` | The index's data, to that bucket. |
| `--backup`, or a `copy` with a `backup` | The index's data, to the bucket of the [snapshots](operations.md#snapshots). |
| `--take-over` with `--peer` | To the [other server](operations.md#two-servers-one-that-takes-over): the requests only the writer answers, with the caller's credential. |
| `gidx find-public`, `find_public`, `searchPublic` | Query words to `api.openverse.org` and `commons.wikimedia.org` (with `OPENVERSE_CLIENT_ID` and `OPENVERSE_CLIENT_SECRET` set, also a token request carrying them), and thumbnail requests to the hosts they name (for Commons, `thumb.wikimedia.org`); with `media` video, Commons video posters from the host its reply names; with `media` audio, each result's preview clip (at most 4 MB) from the host the Openverse result names. Only when named, also query words and the provider's key to `api.unsplash.com` (`UNSPLASH_ACCESS_KEY`), `api.pexels.com` (`PEXELS_API_KEY`) or `pixabay.com` (`PIXABAY_API_KEY`). `--dry-run` sends nothing. Under a local embedder the example image or sound never leaves the machine; a hosted embedder is refused unless `--embed-query` (`embedQuery`) is given (this is unchanged by `embedWords`), and then gets the words, the thumbnails or previews, and the example. |
| `gidx save-public`, `save_public`, `savePublic` | A download from the host the hit names: an image hit's image, an audio hit's clip, a video hit's poster image. For Unsplash, first a call to the photo's `download_location`, as Unsplash's terms ask. |
| A `put` with `format: "firecrawl"` (`gidx put --format firecrawl`, the MCP `put` tool, `gidx serve`, `fromFormat`) | For a page whose `screenshot` is an `https` URL: a DNS lookup of its host, then one download of that image from it, only when every address is public. No redirects are followed and no credentials are sent. A `data:` or base64 screenshot sends nothing. |
| [Local model server](hosted.md#local-model-servers) via `--text-url` or `localTextEmbedder` | To the configured server, the model name, a fixed probe when detecting dimensions, document passages including titles and headings, transcript passages, search words and the optional bearer key. |
| A hosted embedder named with `hostedEmbedder(...)`, `--embedder`, `--next-embedder` or `--space` | To its route: the key from the variable named, and the inputs it embeds. Indexing sends each changed view of a kind the space takes, a passage with its title and headings. The CLI limits `--space` to text and transcripts. A find sends its words to every space, a hosted one included, unless the request says `embedQuery: false` (`--no-embed-query`) or the index or server turns it off (`embedWords: false`, `--no-embed-words`, `GROVEINDEX_EMBED_WORDS=false`); `mode: "keyword"` sends nothing. An example picture or recording is sent only with `embedQuery: true` (`--embed-query`); otherwise it is found by its content hash. Each space left out is named in `spacesLeftOut`. Public search refuses the embedder unless `embedQuery` is set. `pending()` sends nothing. What each route receives is listed below. |
| A [hosted reranker](models.md#hosted-rerankers) named with `hostedReranker(...)` or `--reranker` | To its route on a words search whose page it can change, and never with `mode: "keyword"`: the key, the query and up to four text passages of each of the first 20 documents, each with its title and headings. `gateway` is the Vercel AI Gateway (`ai-gateway.vercel.sh`): requests set `disallowPromptTraining` and, unless retention is `"provider-terms"`, `zeroDataRetention`. `openrouter` is `openrouter.ai`: requests name one provider and, unless retention is `"provider-terms"`, set `zdr: true`. `cloudflare` is `api.cloudflare.com`, which also gets the account id and gateway id: see [Cloudflare Workers AI](#cloudflare-workers-ai). |
| Indexing podcast feeds: `gidx index --feed` or `--opml`, the MCP `index` tool with `feeds` or `opml`, `feedSource` | Requests to the hosts the feeds name: each feed, and an episode's enclosure and publisher transcript when the index asks for that episode, with the `ETag` and `Last-Modified` of the cached copy. Enclosures and publisher transcripts are cached in the state directory. The episodes go on to a server, transcriber, hosted embedder or hosted space only when you name one, as a folder's files do. Over Streamable HTTP, only public `https` addresses are fetched. |
| A document given by `url`: `gidx put --url`, `submit`, HTTP `put` | A request for that URL to its public `https` host, from the machine that runs the [ingest job](library.md#ingest-jobs). The store keeps the URL as given, a signed one included, after the job ends. |
| Folder documents: `gidx index --convert-with <id>`, `convertWith`, `converters` | Conversion is local. A hosted converter, which sends the document off the machine, runs only when the call or the collection's settings name it; `mistral-ocr` sends it to Mistral's service, with the key from `MISTRAL_API_KEY`, and runs only with `retention: "provider-terms"` (`--allow-retention`); `vision` asks for zero data retention (`retention: "zero"`, the default). `pendingFolder` counts such conversions and sends nothing. GroveIndex keeps no copy of a converted source file: only the canonical document, its extracted assets and provenance, in the state directory. |
| A transcriber you pass | Whatever GroveIndex hands it to transcribe. A transcriber marked `paid` or `leavesMachine` runs only when a request names it. |

A local model server on loopback keeps the request on this machine. A server on your network receives the text over that network. GroveIndex treats `localhost`, loopback addresses, private IPv4 addresses (10/8, 172.16/12 and 192.168/16) and IPv6 unique local addresses as local. Other addresses, including other DNS names, require `--allow-public-text` or `allowPublic: true`. Requests do not follow redirects. Use HTTPS across a network. Choose a server you trust to handle and store the text appropriately. GroveIndex does not negotiate retention on this route.

A hosted embedder sends these to its route:

- `cloudflare`: the account id, gateway id, bearer token and text, plus image, audio or video bytes for EmbeddingGemma 2, to `api.cloudflare.com` for Workers AI through your AI Gateway. For `gemini-embedding-2` and `text-embedding-3-large`, the same goes to `gateway.ai.cloudflare.com`, which passes the inputs on to Google or OpenAI. See [Cloudflare Workers AI](#cloudflare-workers-ai) below.
- `gateway`: texts only, to the Vercel AI Gateway (`ai-gateway.vercel.sh`). Under `retention: "zero"` (the default), every request sets the Gateway's `zeroDataRetention` and `disallowPromptTraining` options and pins no host, so the Gateway sends it to a host that serves the model with zero data retention, which may be another than the model's maker (such as Azure for OpenAI's models and Vertex for Google's). A model that no Gateway host serves with zero data retention fails as it does without the option. Under `retention: "provider-terms"`, `zeroDataRetention` is omitted and `disallowPromptTraining` is still sent.
- `openrouter`: texts, and image, audio and video bytes for the kinds the model takes, to `openrouter.ai`, with `dimensions` unless the catalog lists one fixed size. The one provider [docs/openrouter.md](openrouter.md) lists as pinned is sent with fallbacks off and, under `retention: "zero"`, `zdr: true`; for open-weight models it is a host other than the model's maker.
- `openai`: texts to `api.openai.com`; `google`: texts, image bytes, and audio and video clips as inline bytes, to `generativelanguage.googleapis.com`; `mistral`: texts, and image bytes (data URIs) for `mistral-multimodal-embed`, to `api.mistral.ai`.
- `bedrock`: texts, image bytes, and for Nova document page images, audio and video bytes to `bedrock-runtime.<region>.amazonaws.com` (or the caller's `baseUrl`), with the key from the variable named or the named profile's signature.
- `cohere`: texts and image bytes (data URIs) to `api.cohere.com`; `voyage`: texts, and image bytes (data URIs) for `voyage-multimodal-3.5`, to `api.voyageai.com`; `jina`: texts and image bytes to `api.jina.ai`.
- `twelvelabs`: texts, image bytes, audio and video to `api.twelvelabs.io`, media as embedding tasks.

OpenAI, Google, Cohere, Voyage, Jina, Mistral, Twelve Labs and Bedrock document no per-request retention or training option for embeddings, so none is sent; their account or organisation settings govern it. The caller's own vendor account governs retention, so each requires `retention: "provider-terms"` and fails as `invalid_input` naming the option without it. The CLI's `--allow-retention` (and `gidx mcp --allow-retention`) sets `"provider-terms"`. The index records the terms that applied to each hosted embedder and converter, and `gidx status` prints them.

On `openrouter`, under `retention: "zero"` (the default) every request sets `zdr: true`, so OpenRouter sends the inputs only to its zero-data-retention endpoints, and under `"provider-terms"` it does not; `dataCollection: "deny"` also restricts them to providers that do not collect data.

Public provider requests send the User-Agent `GroveIndex/<version> (https://github.com/clockgrove/groveindex; public media search)`.

## Cloudflare Workers AI

All [catalogued Workers AI models](hosted.md#cloudflare-workers-ai) list zero data retention. Under the default `retention: "zero"`, GroveIndex sends `cf-aig-collect-log: false` to [skip gateway logging](https://developers.cloudflare.com/ai-gateway/observability/logging/) and `cf-aig-skip-cache: true` to [bypass caching](https://developers.cloudflare.com/ai-gateway/features/caching/). With `retention: "provider-terms"` (`--allow-retention`), GroveIndex omits both overrides. Your gateway settings then govern logging and caching, so logs can include inputs and responses. The index records the retention setting and `gidx status` reports it.

[Workers AI's data policy](https://developers.cloudflare.com/workers-ai/platform/data-usage/) covers standard inference. Cloudflare discards inputs and embeddings once processing and delivery are complete, subject to safety, security and legal exceptions. It does not train models on this content. Cloudflare may retain operational metadata such as account and model ids, timestamps, request sizes, usage and status codes. AI Gateway always logs metadata and billing details for Unified Billing and Machine Payments requests, even when body logging is off.

`gemini-embedding-2` on this route runs at Google, under the terms of the Google account whose key the gateway holds. It requires `retention: "provider-terms"`, and your gateway settings govern logging and caching. The same holds for `text-embedding-3-large`, which runs at OpenAI under the terms of the account whose key the gateway holds, or of Cloudflare's when the gateway's credits pay.

A hosted reranker on this route follows the same rules. A Workers AI one (`cloudflare/@cf/...`) runs under `"zero"` by default. Jev runs at TypeSafe and requires `"provider-terms"`.

## Media parsing

This section covers HTTP requests on every platform, and MCP over stdio on Linux. On macOS and Windows, which lack this sandbox, `gidx mcp` over stdio parses files as `gidx index` does: in processes with your own user's access. Index only folders and pages you would open yourself.

When an HTTP request or an MCP tool needs FFmpeg, the server reads the media and keeps storage credentials and signing keys in the parent process. FFmpeg runs as a non-root user with nothing of the server's environment, private temporary files and no network access. The kernel limits each process to 2 GiB of address space, including when the server uses the Linux build from setup. See [the server requirements](server.md#ffmpeg-sandbox).

FFmpeg may open only files, and only as one of a fixed list of media containers, so a playlist cannot make it read others. The server sandbox also limits which files FFmpeg can see. Standalone local commands run FFmpeg with the same limits on what it opens and none of your environment, but as your own user.

For HTTP and MCP requests, the server also isolates built-in media type detection, built-in conversion estimates, GroveConvert parsing and local OCR, for the files of a folder and for pushed files. A separate non-root process receives the input bytes and returns results. It has an empty environment, private temporary storage, read-only runtime dependencies and no network access. The sandbox also handles GroveConvert's media checks and ZIP scans for [application-supplied converters](server.md#document-conversion-and-ocr) and counts PDF pages for built-in hosted OCR estimates.

The parent keeps storage credentials and signing keys, reads and writes the cache and contacts vendors. Custom conversion and estimate callbacks receive the input bytes and run with the parent's access.

Inline `bytes` declared as `text/plain` or `text/markdown` share a sandbox with `markdown` and canonical `document` inputs for reading and cutting passages. Where the sandbox cannot start at all, the parent reads and cuts these same inputs. It uses the declared text converter even for text that looks like another format, rejects binary input and applies the same text size limit. Converting server-side files, fetched URLs, blobs named by `sha256` or other byte formats still requires the sandbox. Saved web Markdown is already extracted, so the parent takes it as it is. If a sandbox starts and then fails or hits a limit, the server never retries the parse in the parent. A sandbox failure during estimation stops the forecast with `decode_failed`.

For [built-in web capture](server.md#web-capture), the server fetches the main document, following redirects. The browser runs in a separate non-root sandbox with an empty environment, private temporary storage and no network access. A page cannot cause the browser to contact another host or request more resources from the original host. Application-supplied capture implementations run with the parent's access.

Standalone local conversion and browser capture, and MCP over stdio on macOS and Windows, run outside this sandbox. During standalone capture a web page can load additional resources.

## The folder of a server

A server searches the files in its [index folder](operations.md#a-copy-in-a-bucket). Nothing else serves them: there is no port or socket for the files, and the HTTP server answers a search only with a [credential](access.md). On Linux and macOS, only the account that makes a new index folder can open it, whether a server, `gidx` or your own program made it. A folder that is already there keeps the access it has, so give one you make yourself the mode `0700`. On Windows a folder takes its access from the one above it. An administrator, and any program that runs as the server's account, can read the files.

## Removed documents

`remove` takes documents out of search before it returns. The copies in the store go in two steps, at least 2 minutes apart, so that a search already running can finish:

1. The removal records which files held the documents while it holds the step lock. A folder moves the remaining rows of each recorded file still in use and replaces the indexes. A file already replaced needs no further move.
2. The replaced files are deleted.

Nothing of the documents is then left in the store: not their text, ids, fields, vectors or cached vectors, nor the copies a job kept. With a [copy in a bucket](operations.md#a-copy-in-a-bucket), that includes every object and unfinished upload of the copy there. A [replaced server](operations.md#a-copy-in-a-bucket) can upload a file after that; it goes when the next removal completes. With [two servers](operations.md#two-servers-one-that-takes-over), the one that stands by deletes the files from its own disk some minutes later. When it takes the index over before that, its `removal` is not complete, and has no `since`, until those files are gone. A server that was lost keeps what its disk held until it starts again, so erase the disk of one that never will.

This holds for a removal: `remove`, a document a sync removes, and a rebuild.

**A document saved again or patched** is different. Search finds only the new version at once, but the earlier version's text and field values can stay in the store's files for up to a day. Removing the document clears its earlier versions too. Removing another document can leave a patched version in a different file until its own cleanup. It is not counted in `removal`. To clear it sooner, run [`gidx erase`](cli.md#gidx-erase), or remove the document and save it again.

`index.status()` reports it in `removal`. `{ complete: true }` means no copy of any removed document is left. Otherwise `since` is when the oldest removal with copies left was made. It is absent while the [copy in a bucket](operations.md#a-copy-in-a-bucket) still has files of earlier removals to delete, or may have, as after a start on an empty disk. It is also absent while a server that took the index over still has files on its disk from when it stood by. `remove` returns the time `at` of the removal, so that removal is complete once `removal.complete` is true or `since` is later than `at`. `gidx status` shows the same.

On a server that takes over or follows a copy, a replaced file that could not be deleted is not tried again by itself. The log says so once, and `removal` is `complete: false` with an `error` that says why. Let the server's account delete files in the folder, then start the server again.

- **A server** does both steps on its own and looks every 30 seconds, so it takes about 5 minutes.
- **In code or at the command line**, a later write does them, or you can call `index.finishRemoval()` on an index opened with `backend: "local"`. `gidx erase` does both at once, for removals and for earlier versions of saved documents, without waiting for searches, which can then fail.

To compare an index with your own records, `index.list({ limit: 1000, offset })` returns every document's id in pages. To ask about a few ids, use `index.list({ filter: [{ field: "id", op: "in", value: ids }] })`: an id it does not return is not stored.

A rebuild with other embedders removes the collection from the tables of the earlier ones. A collection that was not rebuilt yet stays there, so `removal` is not complete until it is, and names it in `rebuild`.

A rebuild with a paid embedder keeps the vectors it needs again until it ends, for up to a day. What they came from counts as removed only after that.

**[Snapshots](operations.md#snapshots)** the server took keep what they held. `removal.backups` lists those that can still hold a removed document: the `id` of each, when it was taken and `until` when it is kept. `complete` is about the index and its copy alone. `backupsUnread` is set when the place of the snapshots could not be read, so any of them may hold some. To clear them sooner, delete them with [`gidx snapshots --delete`](cli.md#gidx-snapshots). That can leave none, so take a new one first.

[Restoring a snapshot](operations.md#restore-a-snapshot) does not bring removed documents back, unless you ask for it with `--bring-back`. They are erased again from the restored index, and `removal` is complete once that is done.

Other backups, undelete tools and a bucket's own versioning are outside GroveIndex's reach.

## Deleted files

Search stops finding a deleted file at the next `gidx index`. Its text leaves the disk in two steps:

- **The conversion**, in the [state directory](cli.md#global-options), is deleted by that `gidx index`, or by a later one if it is less than 10 minutes old.
- **The index**, `<folder>/.gidx`, is rewritten without the text by that `gidx index`. The replaced files stay at least 2 minutes, for searches still reading them, and the next `gidx index` after that deletes them. `gidx erase` does it at once.

The old text of an edited file is the earlier version of [a document saved again](#removed-documents): its index files are rewritten with the next deleted file's, or by the first `gidx index` after it is a day old.

To remove both at once, run `gidx index --rebuild`. It embeds every file again, and a search running at that moment can fail.

Some things stay:

- When a folder is found empty, its conversions stay until `--rebuild`, in case its drive is not mounted. Those of a folder that no longer exists stay 30 days from the first `gidx index` of another folder that finds it gone, and go at the next one after that.
- Captured web pages and the podcast cache stay in the state directory.
- Backups, snapshots and undelete tools are outside GroveIndex's reach.

## Removing secrets

Open a local index with `removeSecrets: true`, run `gidx --remove-secrets`, or set `GROVEINDEX_REMOVE_SECRETS=true` for `gidx serve`. The program opening the index chooses this each time. It defaults to off. When enabled, `describe()` and `gidx status` show `removeSecrets: true`.

GroveIndex uses `redactSecrets` without a key to replace known secret formats with `[secret]`. It cleans inline Markdown, canonical documents, fields and metadata before writing the queue or ledger. It cleans converted text, transcripts and generated descriptions as they become available, before making passages or embedding them. It cleans search words before full-text search and embedding. Put and sync results and job status report replacements as `secretsRemoved` when present. A completed folder sync includes replacements made during conversion. Reusing a cleaned conversion adds nothing to the count.

Folder and web sources keep cleaned conversions and captures under separate cache keys. If you supply a custom source that caches text or cuts passages, implement `withSecretRemoval` to clean the complete text first. A secret split across views can escape detection when the index only receives the pieces.

Only known formats are found. Text that just looks like a secret can be replaced. This does not remove personal data in general. Pictures, sound and video are not scanned for secrets. File bytes wait in the queue as given until the document is indexed. A converter sees the original input. IDs and addresses, including URLs, are kept as given. Previously saved documents and snapshots stay as they were. A vector made by a client reflects the text the client had.
