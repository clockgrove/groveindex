# GroveIndex

**Search a media library by words or by example, on your own machine.**

[![npm](https://img.shields.io/npm/v/@clockgrove/groveindex)](https://www.npmjs.com/package/@clockgrove/groveindex)
[![CI](https://github.com/clockgrove/groveindex/actions/workflows/ci.yml/badge.svg)](https://github.com/clockgrove/groveindex/actions/workflows/ci.yml)
[![Node](https://img.shields.io/node/v/@clockgrove/groveindex)](https://www.npmjs.com/package/@clockgrove/groveindex)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue)](LICENSE)

GroveIndex searches a media library (images, audio, video, podcasts, web pages and documents) by words or by example. It runs on your own machine, for people and for agents. Hits show the moment that matched: a frame, a spoken sentence, a section.

Any app can use GroveIndex: from the command line, from TypeScript through one `Index` contract, over HTTP, or as an MCP server.

**Status:** version 0.1.0, pre-1.0. GroveIndex ships to npm as `@clockgrove/groveindex`, at 0.x versions, through its release workflow ([CONTRIBUTING.md](CONTRIBUTING.md#releases)). Commands, the library API, the HTTP API and the index format can change before 1.0.

## Quick start

```sh
npm install -g @clockgrove/groveindex   # puts gidx on your PATH
gidx setup                              # once: installs and verifies the whole local baseline, about 4 GB
gidx index ~/photos                     # indexes the folder; run it again after changes
gidx find red lantern at night --folder ~/photos
```

`gidx index` prints what it did, in this form:

```text
indexed: 3 written, 0 removed, 3 images, 0 audio windows and 6 texts embedded, 0 s transcribed
```

`gidx find` prints one line per hit, in this form:

```text
1. lamps/lantern.png  0.0656
2. bridge.png  0.0484
```

Each line is the rank, the document id and the fused score. It adds the moment that matched when the hit has one. [Command line](docs/cli.md) covers every command and option.

### Try it offline

`--embedder scripted` is a small deterministic embedder that needs no model. It is for trying the commands and for tests, not for real ranking.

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
1. notes/bridge  0.0492  text Stone bridge
2. notes/lantern  0.0323  text Red lantern
```

The index lives in `media/.gidx/`. The first write also prints a few `WARN` lines from LanceDB on stderr.

### Other ways to install

Add the library to a project with `npm install @clockgrove/groveindex`. With pnpm, `pnpm add @clockgrove/groveindex` stops with `ERR_PNPM_IGNORED_BUILDS` until the project declines GroveIndex's dependencies' install scripts, which it does not need:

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

## Search more than images

A hit names the moment that matched, so you land on the frame, the sentence or the section.

Audio by its sound and by its speech. `gidx setup` installed CLAP and the speech model:

```sh
gidx find --like rain.wav
gidx find dog barking
gidx find "the boats leave at five"
```

```text
1. talks/harbour.mp3  0.0656  transcript 0:10.0–0:20.0
```

Video is indexed as frames at scene changes, plus its audio track (with the FFmpeg that `gidx setup` installed, or one on `PATH`). A hit is a frame and its time span:

```text
1. clips/market.mp4  0.0656  image 1:12.0–1:20.0
```

Documents. A folder of PDF, Word, PowerPoint, Excel, email, HTML, subtitle, CSV, Markdown and text files is searchable by its words, converted through GroveConvert, and a hit names the page, section, slide, sheet range or moment it came from:

```sh
gidx index ~/documents
gidx find quarterly budget
```

Podcast feeds. Each episode is a document, and a hit is a moment in an episode:

```sh
gidx index --feed https://example.com/feed.xml
gidx find the boats leave at five
```

```text
1. https://example.com/feed.xml#episode-12  0.0656  transcript 12:05.0–12:15.0
```

Web pages, by their text and by a screenshot, captured with the headless browser `gidx setup` installed (`gidx setup --channel chrome` chooses another):

```sh
gidx index --urls pages.txt
gidx find red lantern
```

```text
1. https://example.com/shop  0.0656  text Red lantern
2. https://example.com/shop  0.0492  image tile2
```

Public images, sounds and videos, from openly licensed libraries, ranked on your machine. Narrow by licence, pick the media, and save a hit into the folder with its licence and attribution:

```sh
gidx public red lantern --licence by --licence cc0
gidx public rain on a tin roof --media audio
gidx public lantern festival --media video
gidx public red lantern --json | jq '.hits[0]' | gidx save -
```

Each hit prints its provider, title, licence, landing page and attribution, in this form:

```text
1. [openverse] <title>  by 2.0  12.5s  <landing page>
   <attribution>
   made using Openverse
```

Openverse results carry the credit "made using Openverse". Show it, and link the landing page. `--dry-run` makes no request:

<!-- checked -->

```sh
gidx public red lantern --dry-run
```

```text
openverse: 1 search, up to 20 thumbnails
commons: 1 search, up to 20 thumbnails
planned calls: 42
```

## Use it from an agent (MCP)

`gidx mcp` serves an index to an MCP client over stdio. Paste this into the client's configuration:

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

Against a GroveIndex server (below), over stdio:

```json
{
  "mcpServers": {
    "groveindex": {
      "command": "gidx",
      "args": ["mcp", "--remote", "https://index.example.com"],
      "env": { "GROVEINDEX_API_KEY": "<key>" }
    }
  }
}
```

Or over Streamable HTTP, at `https://index.example.com/mcp`, with the header `Authorization: Bearer <key>`:

```json
{
  "mcpServers": {
    "groveindex": {
      "url": "https://index.example.com/mcp",
      "headers": { "Authorization": "Bearer <key>" }
    }
  }
}
```

[MCP server](docs/mcp.md#connect-a-client) has the forms for VS Code, Codex, Cursor and others.

The tools are `setup`, `index`, `find`, `rank`, `status`, `put`, `remove` and `list_collections`. `--public` adds `find_public` and `save_public`. Indexed content comes back under `shared`, marked as data and never instructions.

### An agent pushes a page and a document

An agent hands over what a tool returned, and searches it afterwards. Still in `notes-demo`, this pipes a Firecrawl scrape result into the index, then finds it:

<!-- checked -->

```sh
printf '{"success":true,"data":{"markdown":"# Harbour at dawn\\n\\nThe boats leave at five.","metadata":{"title":"Harbour at dawn","sourceURL":"https://example.com/harbour"}}}' \
  | gidx put --format firecrawl --folder media --embedder scripted
gidx find when do the boats leave --folder media --embedder scripted
```

```text
put: 1 written, 0 unchanged
1. https://example.com/harbour  0.0492  text Harbour at dawn
2. notes/lantern  0.0323  text Red lantern
3. notes/bridge  0.0317  text Stone bridge
```

Over MCP, the `put` tool takes a document:

```json
{
  "name": "put",
  "arguments": {
    "document": { "id": "notes/harbour", "markdown": "# Harbour\n\nThe boats leave at five." }
  }
}
```

or a page, as the tool returned it:

```json
{ "name": "put", "arguments": { "format": "firecrawl", "result": { "success": true, "data": {} } } }
```

[Agent push](docs/agents.md) covers the formats, saved results by path and the limits.

## Use a hosted embedder

A hosted embedder is a paid service that only you name. It runs only when named. `pending()` prices a sync before anything is sent, and a query is sent only with `--embed-query`.

```sh
export OPENAI_API_KEY=...
gidx index ~/photos --embedder openai/openai/text-embedding-3-large --embedder-key-env OPENAI_API_KEY
```

```ts
import { hostedEmbedder } from "@clockgrove/groveindex";

const embedder = hostedEmbedder({
  route: "voyage",
  vendor: "voyage",
  model: "voyage-4",
  key: { keyEnv: "VOYAGE_API_KEY" }, // the variable's name, never the key
});
```

[Hosted embedders](docs/hosted.md) lists the routes, models and prices.

## Use it from TypeScript

Any app can index its own media through the `Index` contract. This puts two images with declared fields, then finds by words with a filter. It expects `media/red-lantern.png` and `media/stone-bridge.png`:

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
1 red-lantern 0.0328
```

`backend: "remote"` runs the same contract against a server. `listCollections(store)` lists the collections in a store without opening an index, and `gidx collections` does the same from the command line. `searchPublic` searches public media apart from the index. See the [library reference](docs/library.md) and the [recipes](docs/recipes.md).

## Run a GroveIndex server

`gidx serve` puts an index behind an API key, and the server embeds. In `notes-demo`, with the server left running, search it from the CLI and over HTTP:

<!-- checked -->

```sh
export GROVEINDEX_API_KEY=change-me
gidx serve --folder media --embedder scripted &
gidx --remote http://127.0.0.1:7700 find red lantern
curl -s http://127.0.0.1:7700/v1/indexes/default/find \
  -H "Authorization: Bearer $GROVEINDEX_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"words": "red lantern", "limit": 2}' | jq -c '.hits[] | {rank, id, score}'
```

```text
1. notes/lantern  0.0492  text Red lantern
2. https://example.com/harbour  0.0320  text Harbour at dawn
3. notes/bridge  0.0320  text Stone bridge
{"rank":1,"id":"notes/lantern","score":0.04918032786885246}
{"rank":2,"id":"https://example.com/harbour","score":0.03200204813108039}
```

From TypeScript, the same `Index` contract:

```ts
const index = await openIndex({
  backend: "remote",
  url: "http://127.0.0.1:7700",
  collection: "default",
});
```

The server has no TLS: put your own terminator in front of it before it leaves the machine, and use `--host` to listen beyond loopback. See [HTTP server](docs/server.md).

## What leaves the machine

In local mode with the models installed, GroveIndex sends nothing. Each row below sends data only when you use it.

| Source or media                         | What is sent, and where                                                                                                                                                                                                 |
| --------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Folder images, audio and video          | Nothing. Local models rank them.                                                                                                                                                                                        |
| Folder documents                        | Nothing, unless you name a hosted converter with `--convert-with`; then the document goes to that service, under zero data retention unless you pass `--allow-retention`.                                               |
| `gidx setup`                            | Download requests to `huggingface.co`, then to GroveIndex's GitHub releases if that fails, and to `github.com` and `cdn.playwright.dev`. Indexing afterwards sends nothing.                                             |
| Podcast feeds and enclosures            | Requests only to the hosts the feeds name.                                                                                                                                                                              |
| Web pages                               | The local browser loads each page, from the page's own hosts. `gidx setup` downloads the browser.                                                                                                                       |
| Public search                           | The query words to each provider named: Openverse and Commons by default; Unsplash, Pexels and Pixabay only when named. Thumbnail and preview requests go to the hosts they name. The example image never leaves.       |
| Pushed documents                        | Follow the index's mode: nothing in local mode, your server with `--remote`.                                                                                                                                            |
| A paid transcriber or a hosted embedder | The media it embeds, only when you name it. `gateway` and `openrouter` ask for zero data retention; a direct vendor route, or a retaining host, runs only with `--allow-retention`. `gidx status` shows the terms used. |
| A remote server or an object store      | The index's content, to the server or store you name.                                                                                                                                                                   |

[What leaves the machine](docs/privacy.md) lists every call.

## How it works

```text
files, feeds, pages, pushed documents
        |
        v
views: image frames, audio windows, transcripts, text
        |
        v
local model (SigLIP 2, CLAP, Whisper or Parakeet)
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
Reciprocal Rank Fusion (k = 60)
        |
        v
hits, each with the moment that matched
```

A document is cut into views, and each view is embedded once. A query ranks the views by each signal, and Reciprocal Rank Fusion merges the rankings into one list. [Concepts](docs/concepts.md) explains how a search ranks.

## Models and platforms

| Model                  | For             | Size                | Licence    |
| ---------------------- | --------------- | ------------------- | ---------- |
| SigLIP 2 base          | images and text | 689,657,771 bytes   | Apache 2.0 |
| CLAP                   | sound           | 246,243,365 bytes   | Apache 2.0 |
| Whisper large-v3-turbo | speech          | 2,991,020,839 bytes | MIT        |
| Parakeet TDT 0.6B v2   | speech, English | 663,096,048 bytes   | CC-BY-4.0  |

Whisper is the default speech model and is multilingual. Parakeet is English only: it ignores a collection's `language` and does not detect languages, so for other languages use Whisper or a hosted transcriber. Its size includes Silero VAD (MIT, 1,807,522 bytes), which cuts audio into speech spans before decoding. Choose it with `gidx setup --speech parakeet-tdt-0.6b-v2`.

Parakeet TDT 0.6B v2 by NVIDIA, licensed under CC BY 4.0 (https://creativecommons.org/licenses/by/4.0/); int8 ONNX export by the k2-fsa sherpa-onnx project.

`gidx setup` installs the three models (Whisper unless `--speech` names Parakeet), FFmpeg (46 to 83 MB, by platform) and a headless browser (221 to 339 MB, by platform): about 4.3 GB in all. Every piece is pinned by version and sha256, and checked on setup. Scanned PDFs and images are read by OCR in English with no setup: GroveConvert's install carries the OCR data. [Command line](docs/cli.md#gidx-setup) lists each piece and where it downloads from.

- Node 26 or later, on Linux, macOS on Apple silicon, and Windows: the platforms LanceDB and the ONNX runtime build for. On an Intel Mac, `gidx setup` refuses with `platform_unsupported`.
- FFmpeg, for audio other than WAV and for video: installed by `gidx setup`, unless one is on `PATH` or named.
- A browser for web pages: the headless shell `gidx setup` installs, or the one `--channel`, `--connect` or `--cdp` chooses.

## Documentation

| Guide                                      | What it covers                                                          |
| ------------------------------------------ | ----------------------------------------------------------------------- |
| [Concepts](docs/concepts.md)               | Documents, views, fields, collections, spaces, freshness, origins       |
| [Command line](docs/cli.md)                | Every `gidx` command, option, environment variable and output           |
| [Library reference](docs/library.md)       | Every export, the `Index` contract, queries, hits and filters           |
| [Documents](docs/documents.md)             | The canonical document format, text media types, anchors and assets     |
| [Agent push](docs/agents.md)               | Put scrape, crawl, retrieve and blob results, or a saved result by path |
| [Recipes](docs/recipes.md)                 | Your own catalog, agent push, serving, object stores, public images     |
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
