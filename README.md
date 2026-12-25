# GroveIndex

**Search any media library by words or by example: images, audio, video, documents and web pages, for people and agents.**

[![npm](https://img.shields.io/npm/v/@clockgrove/groveindex)](https://www.npmjs.com/package/@clockgrove/groveindex)
[![CI](https://github.com/clockgrove/groveindex/actions/workflows/ci.yml/badge.svg)](https://github.com/clockgrove/groveindex/actions/workflows/ci.yml)
[![Node](https://img.shields.io/node/v/@clockgrove/groveindex)](https://www.npmjs.com/package/@clockgrove/groveindex)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue)](LICENSE)

Type "dog barking" and get the moment it barks. Hand it a photo and get the photos that look like it. Ask "the quarterly budget" and get page 4 of the PDF. GroveIndex ranks every kind of media in one list, and each hit lands on the moment that matched: a video frame, a spoken sentence, a page or a section.

It runs entirely on your machine: use the `gidx` command line, give an agent its MCP tools, or call the TypeScript library. Hosted models come in only when you name them. To share one index between machines, there is also an [HTTP server](docs/server.md), which is a preview.

GroveIndex is before 1.0, so a minor release can change any part of it. See [versions](docs/concepts.md#versions).

## Quick start

```sh
npm install -g @clockgrove/groveindex   # puts gidx on your PATH
gidx setup                              # once: installs and verifies the local models, FFmpeg and a browser (about 2.3 GB)
gidx index ~/photos                     # indexes the folder; run it again after changes
gidx find red lantern at night --folder ~/photos
```

`gidx index` reports what it did:

```text
indexed: 3 written, 0 removed, 3 images, 0 audio windows and 3 texts embedded, 0 s transcribed
```

`gidx find` prints one line per hit: rank, document id and score, plus the moment that matched when the hit has one.

```text
1. lamps/lantern.png  0.7778
2. sea.png  0.0324
3. bridge.png  0.0000
```

[Command line](docs/cli.md) covers every command and option.

### Try it in 30 seconds, with no download

`--embedder scripted` is a small deterministic embedder that needs no model. It is for trying the commands and for tests; its ranking is not meaningful.

<!-- checked -->

```sh
mkdir -p notes-demo/media && cd notes-demo
printf '# Red lantern\n\nA paper lantern glowing red at the night market.\n' > lantern.md
printf '# Stone bridge\n\nAn old stone bridge over a river in fog.\n' > bridge.md
gidx index media --embedder scripted
gidx put lantern.md --id notes/lantern --folder media --embedder scripted
gidx put bridge.md --id notes/bridge --folder media --embedder scripted
gidx find fog over the river --folder media --embedder scripted
```

It prints:

```text
indexed: 0 written, 0 removed, 0 images, 0 audio windows and 0 texts embedded, 0 s transcribed
put: 1 written, 0 unchanged
put: 1 written, 0 unchanged
1. notes/bridge  1.0000  text Stone bridge
2. notes/lantern  0.0000  text Red lantern
```

The index lives in `media/.gidx/`. The first write also prints a few `WARN` lines from LanceDB on stderr.

### Other ways to install

Add the library to a project with `npm install @clockgrove/groveindex`. With pnpm, `pnpm add @clockgrove/groveindex` stops with `ERR_PNPM_IGNORED_BUILDS` until the project declines its dependencies' install scripts, which GroveIndex does not need:

```sh
printf 'allowBuilds:\n  onnxruntime-node: false\n  protobufjs: false\n' >> pnpm-workspace.yaml
pnpm add @clockgrove/groveindex
```

From a clone, Node runs the TypeScript sources directly, with no build:

```sh
git clone https://github.com/clockgrove/groveindex
cd groveindex
corepack pnpm install --frozen-lockfile
alias gidx="node $PWD/src/cli.ts"
```

## What you can search

One index holds every kind below, and one query ranks them together.

| Media                                     | Found by                                   | A hit lands on                               |
| ----------------------------------------- | ------------------------------------------ | -------------------------------------------- |
| Photos and images                         | words, an example image                    | the image                                    |
| Audio and podcasts                        | words, its sound, what is said, an example | the window of sound or the spoken sentence   |
| Video                                     | words, a frame, its sound, what is said    | the frame and its time span, or the sentence |
| PDF, Word, PowerPoint, Excel, email, HTML | words                                      | the page, section, slide or sheet range      |
| Subtitles, CSV, Markdown, plain text      | words                                      | the section, row range or moment             |
| Web pages                                 | words, the page's text and its screenshot  | the text, or a tile of the screenshot        |
| Documents an agent pushes                 | words                                      | the section                                  |

### By words

```sh
gidx find dog barking                  # a sound
gidx find "the boats leave at five"    # a spoken sentence
gidx find quarterly budget             # a page of a document
```

```text
1. talks/harbour.mp3  0.9130  transcript 0:10.0–0:20.0
```

### By example

```sh
gidx find --like rain.wav              # sounds like this recording
gidx find --like beach.jpg             # looks like this photo
gidx find --like-id clips/market.mp4   # like a document already in the index
```

Words, examples and `--where` field filters mix in one query.

### Audio and video

Audio is embedded by its sound with CLAP and by its speech with Parakeet. Video is indexed as frames at scene changes plus its audio track, with the FFmpeg that `gidx setup` installed or one on `PATH`. A video hit is a frame and its time span:

```text
1. clips/market.mp4  0.7421  image 1:12.0–1:20.0
```

Podcast feeds index each episode as a document, and a hit is a moment in an episode:

```sh
gidx index --feed https://example.com/feed.xml
gidx find the boats leave at five
```

```text
1. https://example.com/feed.xml#episode-12  0.9130  transcript 12:05.0–12:15.0
```

**Recordings are taken to be in English unless you choose another speech model.** The default, Parakeet, also covers [24 other European languages](https://github.com/clockgrove/groveconvert/blob/main/docs/media.md#speech-models). For any other language, such as Japanese or Arabic, choose Whisper, a 3 GB download:

```sh
gidx setup --speech whisper-large-v3-turbo
gidx index                             # hears the recordings again
```

### Documents

A folder of documents is converted through [GroveConvert](https://github.com/clockgrove/groveconvert) and searched by its words. Scanned PDFs and images are read by OCR, in English, with no extra setup.

```sh
gidx index ~/documents
gidx find quarterly budget
```

### Web pages

Pages are captured with the headless browser `gidx setup` installed (`gidx setup --channel chrome` chooses another), and found by their text and by a screenshot:

```sh
gidx index --urls pages.txt
gidx find red lantern
```

```text
1. https://example.com/shop  0.9322  text Red lantern
```

`--sitemap <url>` indexes the pages a sitemap lists. Pages robots.txt disallows are skipped unless you pass `--ignore-robots`. A site that blocks browsers can be captured by a [service you name](docs/cli.md#capture-pages-with-a-service).

### Public, openly licensed media

`gidx find-public` searches openly licensed images, sounds and videos (Openverse and Wikimedia Commons by default) and ranks them on your machine. Public hits stay apart from your own index. A hit enters your folder only when you save it, with its licence and attribution beside it:

```sh
gidx find-public red lantern --licence by --licence cc0
gidx find-public rain on a tin roof --media audio
gidx find-public lantern festival --media video
gidx find-public red lantern --json | jq '.hits[0]' | gidx save-public -
```

Each hit prints its provider, title, licence, landing page and attribution:

```text
1. [openverse] <title>  by 2.0  12.5s  <landing page>
   <attribution>
   made using Openverse
```

Openverse results carry the credit "made using Openverse". Show it, and link the landing page. Unsplash, Pexels and Pixabay are called only when named with `--provider`. `--dry-run` makes no request:

<!-- checked -->

```sh
gidx find-public red lantern --dry-run
```

```text
openverse: 1 search, up to 20 thumbnails
commons: 1 search, up to 20 thumbnails
planned calls: 42
```

## Give it to an agent

`gidx mcp` serves an index to any MCP client over stdio. Paste this into the client's configuration:

```json
{
  "mcpServers": {
    "groveindex": {
      "command": "gidx",
      "args": ["mcp", "--folder", "/path/to/media"]
    }
  }
}
```

Claude Code:

```sh
claude mcp add groveindex -- gidx mcp --folder /path/to/media
```

The tools are `setup`, `index`, `find`, `get`, `outliers`, `status`, `job`, `put`, `patch`, `remove` and `collections`. `--public` adds `find_public` and `save_public`. Indexed content comes back under `shared`, marked as data and never as instructions. [MCP server](docs/mcp.md#connect-a-client) has the forms for VS Code, Codex, Cursor and others, and for a remote server.

### An agent pushes what it found

An agent hands over a tool's result as it came back, and searches it afterwards. Still in `notes-demo`, this pipes a Firecrawl scrape into the index, then finds it:

<!-- checked -->

```sh
printf '{"success":true,"data":{"markdown":"# Harbour at dawn\\n\\nThe boats leave at five.","metadata":{"title":"Harbour at dawn","sourceURL":"https://example.com/harbour"}}}' \
  | gidx put --format firecrawl --folder media --embedder scripted
gidx find when do the boats leave --folder media --embedder scripted
```

```text
put: 1 written, 0 unchanged
1. https://example.com/harbour  1.0000  text Harbour at dawn
2. notes/lantern  0.0000  text Red lantern
3. notes/bridge  0.0000  text Stone bridge
```

Over MCP, the `put` tool takes a markdown document by id:

```json
{
  "name": "put",
  "arguments": {
    "documents": [{ "id": "notes/harbour", "markdown": "# Harbour\n\nThe boats leave at five." }]
  }
}
```

or a tool result, as the tool returned it:

```json
{
  "name": "put",
  "arguments": {
    "format": "firecrawl",
    "result": {
      "success": true,
      "data": {
        "markdown": "# Harbour at dawn\n\nThe boats leave at five.",
        "metadata": { "title": "Harbour at dawn", "sourceURL": "https://example.com/harbour" }
      }
    }
  }
}
```

Putting the same content again writes nothing; a changed document is replaced. [Agent push](docs/agents.md) covers the formats, files and saved results by path, and the limits.

## Build it into your app

Any app indexes its own media through one `Index`, with its own fields to filter on. This puts two images, then finds by words with a filter. It expects `media/red-lantern.png` and `media/stone-bridge.png`. Save it as `shop.mts` in a project that has the package and run `node shop.mts`; the first run downloads SigLIP 2 into `.models`:

<!-- checked -->

```ts
import { loadSiglip2, openIndex, setupModel } from "@clockgrove/groveindex";

const modelsDir = ".models";
await setupModel({ modelsDir });

const index = await openIndex({
  backend: "local",
  dir: ".index",
  collection: "shop",
  embedder: await loadSiglip2(modelsDir),
  fields: { kind: "string", price: "number" },
});

await index.put([
  { id: "red-lantern", file: "media/red-lantern.png", fields: { kind: "lamp", price: 24 } },
  { id: "stone-bridge", file: "media/stone-bridge.png", fields: { kind: "print", price: 48 } },
]);

const { hits } = await index.find({ words: "red lantern", where: ["price<30"] });
for (const hit of hits) console.log(hit.rank, hit.id, hit.score.toFixed(4));
```

Without the model, drop the `setupModel` line and pass `new ScriptedEmbedder()` as `embedder`; it then prints:

```text
1 red-lantern 1.0000
```

The GroveIndex client has the same methods [against a server](#run-a-server). `listCollections(store)` lists the collections in a store without opening an index, and `gidx collections` does the same from the command line. `searchPublic` searches public media apart from the index. See the [library reference](docs/library.md) and the [recipes](docs/recipes.md).

## Share an index

### Run a server

`gidx serve` puts an index behind an API key, and the server embeds. In `notes-demo`, with the server left running, search it from the CLI and over HTTP. The commands use [jq](https://jqlang.org) to read the JSON:

<!-- checked -->

```sh
umask 077
gidx keys new --label search > credential.json
jq '{keys: [.entry]}' credential.json > server.json
jq -r '.keys[0].scope' server.json
```

```text
read
```

Keep `credential.json` private. The server needs only `server.json`. See [Access](docs/access.md) for write keys and filters.

<!-- checked -->

```sh
gidx serve --config server.json --folder media --embedder scripted &
export GROVEINDEX_API_KEY=$(jq -r .secret credential.json)
gidx --server http://127.0.0.1:7700 find red lantern
curl -s http://127.0.0.1:7700/v1/collections/default/find \
  -H "Authorization: Bearer $GROVEINDEX_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"words": "red lantern", "limit": 2}' | jq -c '.hits[] | {rank, id, score}'
```

```text
1. notes/lantern  1.0000  text Red lantern
2. notes/bridge  0.0000  text Stone bridge
3. https://example.com/harbour  0.0000  text Harbour at dawn
{"rank":1,"id":"notes/lantern","score":1}
{"rank":2,"id":"notes/bridge","score":0}
```

From TypeScript, the GroveIndex client has the same methods as a local index. It needs only `fetch`, so it runs in Node, Cloudflare Workers, browsers, Deno and Bun:

```ts
import { GroveIndexClient } from "@clockgrove/groveindex/client";

const index = new GroveIndexClient({
  url: "http://127.0.0.1:7700",
  key: process.env.GROVEINDEX_API_KEY ?? "",
});
const { hits } = await index.find({ words: "red lantern", limit: 2 });
```

In a Worker, pass a secret binding as `key`. See [the GroveIndex client](docs/library.md#the-groveindex-client).

To let a user search only what they may see, mint a short-lived token on your backend and use it as the key:

```ts
import { mintToken } from "@clockgrove/groveindex/client";

const token = await mintToken({
  privateKey, // the secret from `gidx signing-keys new`
  keyId,
  expiresAt: Math.floor(Date.now() / 1000) + 120,
  filter: [{ field: "groupId", op: "=", value: "g7" }],
});
```

`findAcross([mine, team], query)` searches a local index and a server's together. Both must have the same spaces, meaning the same embedders at the same revisions.

For another language, generate a client from the server's OpenAPI document at `/v1/openapi.json`, or from [the copy in this repository](docs/openapi.json).

An agent reaches the server through `gidx mcp --server <url>`, or with an unrestricted write key over Streamable HTTP at `<url>/mcp` with `Authorization: Bearer <key>`. The server has no TLS: put your own terminator in front of it before it leaves the machine, and use `--host` to listen beyond loopback. See [HTTP server](docs/server.md), and [Run your own server](docs/deploy.md) for the container image, Docker and Cloudflare.

### Keep a copy of the index in object storage

An index lives in a folder on a local disk, and can keep a copy of it in an S3-compatible bucket, such as Cloudflare R2 or Amazon S3. Credentials come only from the environment variables you name. A server can also read media from a bucket by content hash, through [GroveStore](https://github.com/clockgrove/grovestore) (`gidx serve --blob-source`): a client sends a view as its sha256 and media type, and the server fetches the bytes itself. See [Keep a copy of the index in object storage](docs/recipes.md#keep-a-copy-of-the-index-in-object-storage) and [HTTP server](docs/server.md).

## Use a local model server

Already running Ollama, LM Studio, vLLM or llama.cpp? Use a larger embedding model such as Qwen3-Embedding for documents, transcripts and word queries while keeping image and sound search. Point `--text-url` at the server's OpenAI-compatible base URL and set `--text-model` to the model it serves. See [setup and examples](docs/hosted.md#local-model-servers). Use loopback to keep text on this machine.

## Hosted models, only when you name them

Local models handle everything by default. A hosted embedder is a paid service you add by name, for example to search long text by meaning with a larger model. It runs through Cloudflare AI Gateway, the Vercel AI Gateway, OpenRouter, or a vendor's own API: OpenAI, Google, Mistral, Amazon Bedrock, Cohere, Voyage, Jina or Twelve Labs.

- **Priced first.** `pending()` counts what a sync would send and prices it in US dollars from the vendor's published rates, or reports `"unknown"`; it never estimates. A search sends its words to a hosted embedder unless told not to (`--no-embed-query`, `--no-embed-words`); an example picture or recording is sent only with `--embed-query`.
- **Zero data retention by default.** Through the Vercel AI Gateway and OpenRouter, every request asks for zero data retention, and a model with no such host fails. Cloudflare Workers AI offers zero retention for standard inference, and GroveIndex asks Cloudflare AI Gateway to skip logging and caching. A vendor's own API runs under your account's terms, as do Google's and OpenAI's models through Cloudflare, so it needs the named opt-out: `--allow-retention` on the CLI, `retention: "provider-terms"` in code. `gidx status` shows the terms each index used.

This adds OpenAI's `text-embedding-3-large`, through the Gateway, as a space for text and transcripts beside the local models:

```sh
export AI_GATEWAY_API_KEY=...
gidx index ~/documents --space gateway/openai/text-embedding-3-large --space-key-env AI_GATEWAY_API_KEY
```

For [Workers AI through Cloudflare AI Gateway](docs/hosted.md#cloudflare-workers-ai), set `CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_GATEWAY_ID` and `CLOUDFLARE_API_TOKEN` in your environment. The token needs the AI Gateway Run permission to run Workers AI through the authenticated gateway.

Use `--space` to add Qwen3 for text and transcripts. This flag restricts even a multimodal model to text.

```sh
gidx index ~/documents --space cloudflare/qwen/qwen3-embedding-0.6b --space-key-env CLOUDFLARE_API_TOKEN
```

For text, images, audio and video, select EmbeddingGemma 2 as the main embedder.

```sh
gidx index ~/media --embedder cloudflare/google/embeddinggemma-2 --embedder-key-env CLOUDFLARE_API_TOKEN
```

In code, a vendor's own API with the opt-out:

```ts
import { hostedEmbedder } from "@clockgrove/groveindex";

const embedder = hostedEmbedder({
  route: "voyage",
  vendor: "voyage",
  model: "voyage-4",
  key: { keyEnv: "VOYAGE_API_KEY" }, // the variable's name, never the key
  retention: "provider-terms",
});
```

[Hosted embedders](docs/hosted.md) lists the routes, models and prices.

## What leaves the machine

With the local models installed, GroveIndex sends nothing. Each row below sends data only when you use it.

| Source or media                         | What is sent, and where                                                                                                                                                                                                                                                               |
| --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Folder images, audio and video          | Nothing by default. A hosted `--embedder` receives the views it supports. A hosted `--space` receives only text, including transcripts.                                                                                                                                               |
| Folder documents                        | Nothing by default. A hosted converter receives the document. A hosted embedder receives the extracted views it supports.                                                                                                                                                             |
| `gidx setup`                            | Download requests to `huggingface.co`, then to GroveIndex's GitHub releases if that fails, and to `github.com` and `cdn.playwright.dev`. Indexing afterwards sends nothing.                                                                                                           |
| Podcast feeds and enclosures            | Requests to the hosts the feeds name. What is sent on follows folder images, audio and video.                                                                                                                                                                                         |
| Web pages                               | The local browser loads each page, from the page's own hosts.                                                                                                                                                                                                                         |
| Public search                           | The query words to each provider named: Openverse and Commons by default; Unsplash, Pexels and Pixabay only when named. Thumbnail and preview requests go to the hosts they name. With a hosted embedder and `--embed-query`, the embedder also receives query inputs and thumbnails. |
| Pushed documents                        | Follow the index's mode: nothing in local mode, your server with `--server`.                                                                                                                                                                                                          |
| A paid transcriber or a hosted embedder | Only the inputs it processes when you name it. `cloudflare`, `gateway` and `openrouter` request zero retention by default. Direct vendor routes require `--allow-retention`. `gidx status` shows the terms used.                                                                      |
| A GroveIndex server or a bucket         | The index's content, to the server or bucket you name.                                                                                                                                                                                                                                |

[What leaves the machine](docs/privacy.md) lists every call.

## How it works

```text
files, feeds, pages, pushed documents
        |
        v
views: image frames, audio windows, transcripts, text
        |
        v
local model (SigLIP 2, Bekko, CLAP, Whisper or Parakeet)
        |
        v
index: vectors (LanceDB) + full text

query: words or an example
        |
        v
signals: words-image, words-audio, words-text, words-fulltext, example
narrowed by filters (where)
        |
        v
words mixed by score, examples by rank
        |
        v
hits, each with the moment that matched
```

A document is cut into views, and each view is embedded once. A query ranks the views by each signal. The words' rankings mix by their scores: full text counts as much as its best passage holds of the query's rare words, and the vectors count for the rest. An example's rankings merge by Reciprocal Rank Fusion, and a query with several inputs (its words and each example) fuses their lists by rank with equal weight. [Concepts](docs/concepts.md) explains how a search ranks.

## Models and requirements

`gidx setup` installs and verifies the local baseline in one step. Every piece is pinned by version and sha256, and checked on install.

Local models automatically try CUDA on Linux x64, DirectML on Windows x64 and CoreML on macOS arm64. They use the CPU elsewhere and warn before retrying on CPU if acceleration fails. Use `gidx --device cpu index` for one run or set `GROVEINDEX_DEVICE=cpu`. Check `gidx status` for each model's [execution provider](docs/models.md#hardware-acceleration).

| Model                  | For                                                                        | Size                | Licence    |
| ---------------------- | -------------------------------------------------------------------------- | ------------------- | ---------- |
| SigLIP 2 base          | images and words for images                                                | 689,657,771 bytes   | Apache 2.0 |
| Bekko v1 a25m          | documents and transcripts, in more than 100 languages                      | 233,712,076 bytes   | MIT        |
| ms-marco-MiniLM-L-6-v2 | passage reranking                                                          | 23,856,961 bytes    | Apache 2.0 |
| BGE base en v1.5       | search words, on [Cloudflare](docs/hosted.md#words-embedded-on-the-server) | 110,795,816 bytes   | MIT        |
| CLAP                   | sound                                                                      | 246,243,365 bytes   | Apache 2.0 |
| Parakeet TDT 0.6B v3   | speech, the default                                                        | 673,414,913 bytes   | CC-BY-4.0  |
| Whisper large-v3-turbo | speech, most languages                                                     | 2,991,020,839 bytes | MIT        |

For local document search, [Bekko](docs/models.md#documents-and-transcripts) reads each passage with its title and headings. GroveIndex combines semantic matches with full-text matches. For a local words search, a MiniLM cross-encoder reads the query together with each of the top ten hits to refine their order. You get the original passage and anchor.

Parakeet is the default speech model, for [recordings in English](#audio-and-video) and other European languages. Its size includes Silero VAD (MIT, 1,807,522 bytes), which cuts audio into speech spans first. A paid or off-machine transcriber you pass in code runs only when named ([recipe](docs/recipes.md#see-the-work-before-a-paid-transcriber-runs)).

Parakeet TDT 0.6B v3 by NVIDIA, licensed under CC BY 4.0 (https://creativecommons.org/licenses/by/4.0/); int8 ONNX export by the k2-fsa sherpa-onnx project.

Setup also installs FFmpeg (67 to 146 MB, by platform) and a headless browser (221 to 339 MB): about 2.3 GB in all, or 4.6 GB with Whisper. [Command line](docs/cli.md#gidx-setup) lists each piece and where it downloads from.

- Node 26 or later (on an older one `gidx` says so and exits), on Linux, macOS on Apple silicon, and Windows: the platforms LanceDB and the ONNX runtime build for. On an Intel Mac, `gidx setup` refuses with `platform_unsupported`.
- FFmpeg, for audio other than WAV and for video: installed by `gidx setup`, unless one is on `PATH` or named.
- A browser for web pages: the headless shell `gidx setup` installs, or the one `--channel`, `--connect` or `--cdp` chooses.

## Documentation

| Guide                                      | What it covers                                                          |
| ------------------------------------------ | ----------------------------------------------------------------------- |
| [Concepts](docs/concepts.md)               | Documents, views, fields, collections, spaces, freshness, origins       |
| [Command line](docs/cli.md)                | Every `gidx` command, option, environment variable and output           |
| [Library reference](docs/library.md)       | Every export, the `Index` methods, queries, hits and filters            |
| [Documents](docs/documents.md)             | The canonical document format, text media types, anchors and assets     |
| [Agent push](docs/agents.md)               | Put scrape, crawl, retrieve and blob results, or a saved result by path |
| [Recipes](docs/recipes.md)                 | Your own catalog, agent push, serving, a bucket copy, public images     |
| [Run your own server](docs/deploy.md)      | The container image, on Docker or Cloudflare                            |
| [HTTP server](docs/server.md)              | Routes, auth, sync modes and the content-addressed blob source          |
| [MCP server](docs/mcp.md)                  | Tools, inputs and the `shared` envelope                                 |
| [Hosted embedders](docs/hosted.md)         | Routes, models, dimensions and prices                                   |
| [Errors](docs/errors.md)                   | Every error code, its HTTP status and the fix                           |
| [OpenRouter models](docs/openrouter.md)    | OpenRouter's embedding models, their providers and prices               |
| [What leaves the machine](docs/privacy.md) | Every network call GroveIndex can make, and when                        |
| [Search bench](docs/bench.md)              | How search quality and speed are measured, and the bars they meet       |

## Get help

[Open an issue](https://github.com/clockgrove/groveindex/issues) for a bug or a question. Report a vulnerability privately, as [SECURITY.md](SECURITY.md) describes. To contribute, read [CONTRIBUTING.md](CONTRIBUTING.md).

## License

[MIT](LICENSE)
