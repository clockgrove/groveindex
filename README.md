<img src="https://media.githubusercontent.com/media/clockgrove/groveindex/main/docs/img/logo.png" alt="GroveIndex logo: an owl with leaves for ear tufts, looking through a magnifying glass" width="120">

# GroveIndex

[![npm](https://img.shields.io/npm/v/@clockgrove/groveindex)](https://www.npmjs.com/package/@clockgrove/groveindex)
[![Downloads](https://img.shields.io/npm/dm/@clockgrove/groveindex)](https://www.npmjs.com/package/@clockgrove/groveindex)
[![CI](https://github.com/clockgrove/groveindex/actions/workflows/ci.yml/badge.svg)](https://github.com/clockgrove/groveindex/actions/workflows/ci.yml)
[![Node](https://img.shields.io/node/v/@clockgrove/groveindex)](https://www.npmjs.com/package/@clockgrove/groveindex)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue)](LICENSE)

**Search any media library by words or by example: images, audio, video, documents and web pages, for people and agents.**

Type "dog barking" and get the moment it barks. Hand it a photo and get the photos that look like it. Ask "the quarterly budget" and get page 4 of the PDF. Point it at [your notes](#search-your-notes-or-wiki) and your agent can search them.

- **One list for every kind of media.** One query ranks images, sound, speech, video, documents and web pages together.
- **A hit lands on the moment that matched:** a video frame, a spoken sentence, a page or a section.
- **It runs on your machine.** The models are local, and a hosted model runs only when you name it.
- **It is built for agents.** An agent searches through MCP tools, and pushes in what it reads.
- **One API, three ways in:** the `gidx` command line, the MCP server and a TypeScript library. The same calls work against a [server](#share-an-index-from-a-server) that several machines share.

## Quick start

GroveIndex needs Node 26 or later.

```sh
npm install -g @clockgrove/groveindex   # puts gidx on your PATH
```

This first search needs no download. `--embedder scripted` is a small deterministic embedder for trying the commands and for tests. It matches words; it does not understand meaning.

<!-- checked -->

```sh
mkdir -p notes-demo/notes && cd notes-demo
printf '# Red lantern\n\nA paper lantern glowing red at the night market.\n' > notes/lantern.md
printf '# Stone bridge\n\nAn old stone bridge over a river in fog.\n' > notes/bridge.md
gidx index notes --embedder scripted
gidx find fog over the river --folder notes --embedder scripted
```

It prints what it indexed, then one line per hit: rank, document id, score, and the place that matched.

```text
indexed: 2 written, 0 removed, 0 images, 0 audio windows and 8 texts embedded, 0 s transcribed
1. bridge.md  1.0000  text Stone bridge
2. lantern.md  0.0000  text Red lantern
```

The index lives in `notes/.gidx/`. Git ignores its contents automatically.

## Search your own media

```sh
gidx setup                       # once: the local models, FFmpeg and a browser, about 2.2 GB
gidx index ~/photos              # any folder; run it again after changes
gidx find red lantern at night --folder ~/photos
```

```text
1. lamps/lantern.png  0.7778
2. sea.png  0.0324
3. bridge.png  0.0000
```

`--folder` defaults to the current folder. Add `--json` to any command for the whole result. [Command line](docs/cli.md) covers every command and option.

## Search your notes or wiki

An [Obsidian](https://obsidian.md) or [Tolaria](https://github.com/refactoringhq/tolaria) vault, or any other folder of Markdown, works as it is:

```sh
gidx index ~/vault               # after gidx setup; run it again after changes
gidx find what did we decide about the harbour plan --folder ~/vault
claude mcp add notes -- gidx mcp --folder ~/vault
```

- **Search the whole folder** for answers in notes, screenshots and PDFs. Add `--where ext=md` when you want only Markdown notes.
- **Your files stay as they are.** The index lives in `~/vault/.gidx/`. Git ignores its contents automatically.
- Files and folders whose names start with a dot, such as `.obsidian` and `.trash`, are left out.

## What you can search

| Media                                     | Found by                                   | A hit lands on                               |
| ----------------------------------------- | ------------------------------------------ | -------------------------------------------- |
| Photos and images                         | words, an example image                    | the image                                    |
| Audio and podcasts                        | words, its sound, what is said, an example | the window of sound or the spoken sentence   |
| Video                                     | words, a frame, its sound, what is said    | the frame and its time span, or the sentence |
| PDF, Word, PowerPoint, Excel, email, HTML | words                                      | the page, section, slide or sheet range      |
| Subtitles, CSV, Markdown, plain text      | words                                      | the section, row range or moment             |
| Web pages                                 | words, the page's text and its screenshot  | the text, or a tile of the screenshot        |
| Documents an agent pushes                 | words                                      | the section                                  |

By words:

```sh
gidx find dog barking                  # a sound
gidx find "the boats leave at five"    # a spoken sentence
gidx find quarterly budget             # a page of a document
```

```text
1. talks/harbour.mp3  0.9130  transcript 0:10.0–0:20.0
```

By example, alone or mixed with words and `--where` field filters:

```sh
gidx find --like rain.wav              # sounds like this recording
gidx find --like beach.jpg             # looks like this photo
gidx find --like-id clips/market.mp4   # like a document already in the index
```

```text
1. clips/market.mp4  0.7421  image 1:12.0–1:20.0
```

Beyond a folder:

```sh
gidx index --feed https://example.com/feed.xml   # a podcast feed: a hit is a moment in an episode
gidx index --url-file pages.txt                  # web pages, found by their text and a screenshot
gidx index --sitemap https://example.com/sitemap.xml
gidx find-public red lantern --licence cc0       # openly licensed images, sounds and videos
```

- **Speech runs on the CPU.** The default, Cohere Transcribe 2.0 Nano (`cohere-transcribe-2.0-nano`, 547 MB, Apache-2.0), covers Arabic, German, Greek, English, Spanish, French, Italian, Japanese, Korean, Dutch, Polish, Portuguese, Vietnamese and Chinese. For other European languages run `gidx setup --speech parakeet-tdt-0.6b-v3` (673 MB, CC BY 4.0 with MIT-licensed Silero VAD). For the rest run `gidx setup --speech whisper-large-v3-turbo` (3.0 GB, MIT). Then run `gidx index`. See [the language of recordings](docs/models.md#the-language-of-recordings).
- **Scanned PDFs and images are read by OCR**, in English, with no extra setup. Documents are converted through [GroveConvert](https://github.com/clockgrove/groveconvert).
- **Public hits stay apart from your index** until you save one, with its licence and attribution beside it. See [`gidx find-public`](docs/cli.md#gidx-find-public).
- **Feeds and web pages** have their options in [podcast feeds](docs/cli.md#podcast-feeds) and [index web pages](docs/cli.md#index-web-pages).

[Concepts](docs/concepts.md) explains documents, fields and how a search ranks.

## Why not just LanceDB?

GroveIndex is built on [LanceDB](https://github.com/lancedb/lancedb), and we like it a lot. LanceDB is a database: give it text and vectors, and it searches them very well. It can call an embedding model for you, too. It does not open your video, hear the speech in it, or know which second matched. That part is left to you, and it is most of the work:

| To search a folder of media, you need                       | With LanceDB alone                      | With GroveIndex          |
| ----------------------------------------------------------- | --------------------------------------- | ------------------------ |
| Frames from video, windows of sound, pages of a PDF         | You write it                            | Done                     |
| Speech turned into text, with its times                     | You choose and run a model              | Done, on your machine    |
| A model for each kind of media, and one ranking across them | You choose them and combine the results | Done                     |
| Long text cut into passages                                 | You write it                            | Done, along its sections |
| A hit that names the moment, page or section                | You design it                           | Done                     |
| Changed, moved and deleted files                            | You track them                          | `gidx index` again       |
| Indexes built and files merged as it grows                  | You schedule it                         | Done                     |
| Tools for an agent, and a server with keys                  | You build them                          | `gidx mcp`, `gidx serve` |

Other vector databases leave you the same work, though some can embed a whole image or video for you. The other tools we looked at each do a part of it:

- **Search tools for one kind of media** do photos, or video, or documents. You run several, and get several lists.
- **Media pipelines** such as [Pixeltable](https://github.com/pixeltable/pixeltable) are free and can do much more than search. You declare the steps and the models yourself.
- **Hosted search services** can do the whole job, for a price per minute or page, and your files go to them.

We know of no other free tool that does all of this from one install. GroveIndex is MIT licensed, and you pay for nothing but the machine it runs on.

**Use something else when** you already have your vectors and only need to store and search them: use LanceDB. For one index spread over many machines, use a distributed search engine: GroveIndex runs each index on one server.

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

Teach the agent to use it well with the [GroveIndex skill](skills/groveindex/SKILL.md):

```sh
npx skills add clockgrove/groveindex
```

In Claude Code, `/plugin install groveindex --marketplace clockgrove/groveindex` does the same. The npm package carries the skill of its own version.

The tools are `setup`, `index`, `find`, `get`, `outliers`, `status`, `job`, `put`, `patch`, `remove` and `collections`. `--public` adds `find_public` and `save_public`. Indexed content comes back under `shared`, marked as data and never as instructions. [MCP server](docs/mcp.md) has each tool's inputs and results, the forms for VS Code, Codex, Cursor and others, and the way to reach a remote server.

An agent also pushes in what it reads, and finds it later. The `put` tool takes a markdown document by id:

```json
{
  "name": "put",
  "arguments": {
    "documents": [{ "id": "notes/harbour", "markdown": "# Harbour\n\nThe boats leave at five." }]
  }
}
```

It also takes a tool's result as the tool returned it, such as a web scrape. From the command line, still in `notes-demo`:

<!-- checked -->

```sh
printf '{"success":true,"data":{"markdown":"# Harbour at dawn\\n\\nThe boats leave at five.","metadata":{"title":"Harbour at dawn","sourceURL":"https://example.com/harbour"}}}' \
  | gidx put --format firecrawl --folder notes --embedder scripted
gidx find when do the boats leave --folder notes --embedder scripted
```

```text
put: 1 written, 0 unchanged
1. https://example.com/harbour  1.0000  text Harbour at dawn
2. lantern.md  0.0000  text Red lantern
3. bridge.md  0.0000  text Stone bridge
```

Putting the same content again writes nothing; a changed document is replaced. [Agent push](docs/agents.md) covers the formats, files and saved results by path, and the limits.

## Build it into your app

Any app indexes its own media through one `Index`, with its own fields to filter on. This puts two images, then finds by words with a filter. It expects `media/red-lantern.png` and `media/stone-bridge.png`. Save it as `shop.mts` in a project that has the package (`npm install @clockgrove/groveindex`) and run `node shop.mts`; the first run downloads SigLIP 2 into `.models`:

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
1 red-lantern 0.9758
```

[Library](docs/library.md) describes every method, [Recipes](docs/recipes.md) has complete programs, and the [library reference](docs/reference.md) lists every export.

With pnpm, `pnpm add @clockgrove/groveindex` stops with `ERR_PNPM_IGNORED_BUILDS` until the project declines its dependencies' install scripts, which GroveIndex does not need:

```sh
printf 'allowBuilds:\n  onnxruntime-node: false\n  protobufjs: false\n' >> pnpm-workspace.yaml
pnpm add @clockgrove/groveindex
```

## Share an index from a server

`gidx serve` puts an index behind an API key, and the server embeds, so clients need no models. In `notes-demo`, make a read key. The commands use [jq](https://jqlang.org) to read the JSON:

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

Keep `credential.json` private. The server needs only `server.json`. Then start the server, and search it from the command line and over HTTP:

<!-- checked -->

```sh
gidx serve --config server.json --folder notes --embedder scripted &
export GROVEINDEX_API_KEY=$(jq -r .secret credential.json)
gidx --server http://127.0.0.1:7700 find red lantern
curl -s http://127.0.0.1:7700/v1/collections/default/find \
  -H "Authorization: Bearer $GROVEINDEX_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"words": "red lantern", "limit": 2}' | jq -c '.hits[] | {rank, id, score}'
```

```text
1. lantern.md  1.0000  text Red lantern
2. bridge.md  0.0000  text Stone bridge
3. https://example.com/harbour  0.0000  text Harbour at dawn
{"rank":1,"id":"lantern.md","score":1}
{"rank":2,"id":"bridge.md","score":0}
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

The server has no TLS: put your own terminator in front of it before it leaves the machine, and use `--host` to listen beyond loopback.

| To                                                           | Read                                                             |
| ------------------------------------------------------------ | ---------------------------------------------------------------- |
| Run the published container image on Docker or Cloudflare    | [Run your own server](docs/deploy.md)                            |
| Let each user search only what they may see: keys and tokens | [Access](docs/access.md)                                         |
| Call the HTTP API, or generate a client for it               | [HTTP server](docs/server.md), [openapi.json](docs/openapi.json) |
| Connect an agent to the server                               | [MCP server](docs/mcp.md#against-a-groveindex-server)            |
| Search a local index and a server's together                 | [Search across indexes](docs/library.md#search-across-indexes)   |
| Keep a copy of the index in an S3-compatible bucket          | [A copy in a bucket](docs/operations.md#a-copy-in-a-bucket)      |
| Let the server read media from a bucket by content hash      | [Read media by hash](docs/server.md#read-media-by-hash)          |
| Watch health, logs, metrics, memory and disk                 | [Operations](docs/operations.md)                                 |

## What stays private

Indexing and searching a folder with the local models sends nothing off the machine. Data leaves only through what you use by name:

- **`gidx setup`** downloads the models, FFmpeg and the browser.
- **Feeds and web pages** are fetched from the hosts they name.
- **`gidx find-public`** sends the query words to each provider: Openverse and Wikimedia Commons by default; Unsplash, Pexels and Pixabay only when named.
- **A hosted embedder, transcriber or converter** receives only the inputs it processes. The `cloudflare`, `gateway` and `openrouter` routes ask for zero data retention by default. A vendor's own API runs under your account's terms, so it needs `--allow-retention`. `gidx status` shows the terms each index used.
- **A server or a bucket you name** receives the index's content.

[What leaves the machine](docs/privacy.md) lists every call.

## Larger and hosted models

The local models handle everything by default. Two options exist for searching long text by meaning with a larger model:

- **A local model server.** With Ollama, LM Studio, vLLM or llama.cpp, point `--text-url` at its OpenAI-compatible base URL and set `--text-model`. Image and sound search stay as they are. See [local model servers](docs/hosted.md#local-model-servers).
- **A hosted embedder**, a paid service: through Cloudflare AI Gateway, the Vercel AI Gateway or OpenRouter, or a vendor's own API. This adds OpenAI's `text-embedding-3-large`, through the Vercel AI Gateway, as a space for text and transcripts beside the local models:

  ```sh
  export AI_GATEWAY_API_KEY=...
  gidx index ~/documents --space gateway/openai/text-embedding-3-large --space-key-env AI_GATEWAY_API_KEY
  ```

A key is read only from the environment variable you name. [Hosted embedders](docs/hosted.md) lists the routes, models and prices, and says what a search sends.

## Requirements

- **About 2.2 GB of disk for the local models**, FFmpeg and a headless browser, or about 2.3 GB with Parakeet or 4.6 GB with Whisper. `gidx setup` installs them once, pinned by version and checked by sha256. [Local models](docs/models.md) names each with its size and licence.
- **Node 26 or later.** On an older one `gidx` says so and exits.
- **Stable within a major version.** [Versions](docs/concepts.md#versions) says what that covers.
- **Linux, macOS on Apple silicon, or Windows.** On an Intel Mac, `gidx setup` refuses with `platform_unsupported`.
- **A GPU is optional.** On Linux x64 with a working NVIDIA card, `gidx setup` automatically downloads about 484 MB for text and 408 MB more for pictures and sounds. These NVIDIA packages come from `files.pythonhosted.org` under `LicenseRef-NVIDIA-Proprietary`. `npm install` brings ONNX Runtime's CUDA provider. Where install scripts are off, setup downloads it from `api.nuget.org` (229 MB). Use `gidx setup --no-cuda` to skip these files. Nano always runs on the CPU. Models with acceleration support try CUDA on Linux x64, DirectML on Windows x64 and CoreML on macOS arm64. They use the CPU elsewhere or if acceleration fails. `GROVEINDEX_DEVICE=cpu` forces the CPU. With CUDA on Linux x64, setup also downloads [ModernBERT](docs/models.md#modernbert) (300 MB). Local MCP uses it automatically with the default models when it fits on the card (about 1.2 GB). It puts the right passage first more often. Use `gidx setup --no-rerank` to opt out.

## Documentation

[docs/README.md](docs/README.md) is the map of every page. The ones most readers need:

| To                                                    | Read                                       |
| ----------------------------------------------------- | ------------------------------------------ |
| Understand documents, fields, collections and ranking | [Concepts](docs/concepts.md)               |
| Look up a `gidx` command, option or variable          | [Command line](docs/cli.md)                |
| Connect an agent and learn each tool                  | [MCP server](docs/mcp.md)                  |
| Push a scrape, a crawl or a saved result              | [Agent push](docs/agents.md)               |
| Call the library from TypeScript                      | [Library](docs/library.md)                 |
| Copy a complete program for a common job              | [Recipes](docs/recipes.md)                 |
| Run a server on Docker or Cloudflare                  | [Run your own server](docs/deploy.md)      |
| Fix an error by its code                              | [Errors](docs/errors.md)                   |
| See every network call                                | [What leaves the machine](docs/privacy.md) |
| See how quality and speed are measured                | [Search bench](docs/bench.md)              |

## Built on

GroveIndex turns media into something you can search, and these projects do much of the work:

- **Search and storage:** [LanceDB](https://github.com/lancedb/lancedb) holds the index and searches its words and vectors. [GroveStore](https://github.com/clockgrove/grovestore) lets a server read files you keep in a folder or a bucket.
- **Reading files:** [GroveConvert](https://github.com/clockgrove/groveconvert) turns documents, email and speech into text with page numbers and times. Its README [names the parsers it uses](https://github.com/clockgrove/groveconvert#built-on). [FFmpeg](https://ffmpeg.org) decodes audio and video.
- **Models:** [SigLIP 2](https://huggingface.co/google/siglip2-base-patch16-224) by Google (images), [CLAP](https://huggingface.co/laion/clap-htsat-unfused) by LAION (sound), [Bekko](https://huggingface.co/hotchpotch/bekko-embedding-v1-a25m) by Yuichi Tateno (text), Cohere Transcribe 2.0 Nano by Cohere, [Parakeet](https://huggingface.co/nvidia/parakeet-tdt-0.6b-v3) by NVIDIA with [Silero VAD](https://github.com/snakers4/silero-vad), or [Whisper](https://github.com/openai/whisper) by OpenAI (speech).
- **Running the models:** [Transformers.js](https://github.com/huggingface/transformers.js) by Hugging Face, [sherpa-onnx](https://github.com/k2-fsa/sherpa-onnx) and [ONNX Runtime](https://github.com/microsoft/onnxruntime).
- **Web pages and feeds:** [Playwright](https://playwright.dev) captures pages in a headless Chromium, [htmlparser2](https://github.com/fb55/htmlparser2) reads sitemaps, and [Feedsmith](https://github.com/macieklamberski/feedsmith) reads podcast feeds.
- **Agents and servers:** the [MCP TypeScript SDK](https://github.com/modelcontextprotocol/typescript-sdk) and [Hono](https://hono.dev).

[Local models](docs/models.md) lists the licence of each model.

## Get help

[Open an issue](https://github.com/clockgrove/groveindex/issues) for a bug or a question. Report a vulnerability privately, as [SECURITY.md](SECURITY.md) describes. To contribute, or to run from a clone, read [CONTRIBUTING.md](CONTRIBUTING.md).

## License

[MIT](LICENSE)
