# GroveIndex

**Search a media library by words or by example, on your own machine.**

[![CI](https://github.com/clockgrove/groveindex/actions/workflows/ci.yml/badge.svg?event=merge_group)](https://github.com/clockgrove/groveindex/actions/workflows/ci.yml?query=event%3Amerge_group)
[![License: MIT](https://img.shields.io/github/license/clockgrove/groveindex)](LICENSE)

GroveIndex is for developers who want image, audio and text search inside their own app, and for agents that need to find files. It ranks with pinned local models (SigLIP2 for images and text, CLAP and Whisper for audio), so a search sends nothing off the machine unless you name a hosted embedder. Use it from the command line, from TypeScript, over HTTP, or as an MCP server.

```sh
cd ~/photos
gidx setup                                   # download the pinned image model once
gidx index                                   # index the folder
gidx find red lantern at night               # by words
gidx find --like beach.jpg --where ext=jpg   # by example, with a filter
```

**Status:** version 0.1.0, pre-1.0. GroveIndex ships to npm as `@clockgrove/groveindex`, at 0.x versions, through its release workflow ([CONTRIBUTING.md](CONTRIBUTING.md#releases)). Commands, the library API, the HTTP API and the index format can change before 1.0.

## What it does

- **Finds by words, by example, or both.** An example is a file or an indexed document. Every ranking fuses into one list, and each hit says which rankings placed it.
- **Filters by typed fields.** You declare fields (`string`, `number`, `strings`, `version`) and narrow a search with `--where` expressions or structured filters.
- **Re-indexes only what changed.** Each document carries a version. A sync embeds new and changed documents and removes deleted ones.
- **Takes documents from anywhere.** A folder, web pages from a URL list or a sitemap (`gidx index --urls`, `--sitemap`), your own catalog through a `Source`, or documents an agent hands over with `put`.
- **Indexes podcast feeds.** `gidx index --feed <url>` or `--opml <file>` makes each episode a document, downloads an episode only when the index needs it, and uses a publisher's timed transcript instead of the transcriber ([podcast feeds](docs/cli.md#podcast-feeds)). You must hold the rights to send episodes and transcripts to a transcriber you name.
- **Searches public images, sounds and videos too.** `gidx public` searches openly licensed libraries live and ranks the hits locally (`--media audio` or `--media video` for sounds and videos; audio ranking needs `gidx setup audio`); `gidx save` copies one into your folder with its licence and attribution. Beyond the query words and thumbnails, it fetches Commons video posters from the host the reply names and, for audio, each preview from the host the Openverse result names; `gidx save` downloads the hit's image, clip or poster. The example image or sound never leaves the machine.
- **Serves agents.** `gidx mcp` is an MCP server. Indexed content comes back under `shared`, marked as data and never instructions.
- **Embeds through a hosted service if you ask.** Name a hosted embedder (`hostedEmbedder(...)` or `--embedder route/vendor/model`) and `pending()` prices a sync before it sends anything.
- **Runs remote when you need it.** `gidx serve` puts an index behind an API key, and the same `Index` contract works against it.

`gidx setup` installs the image model, which ranks images and text. `gidx setup audio` adds CLAP, which ranks audio by its sound, and a speech model (Whisper base by default; `--speech whisper-large-v3-turbo` or `--speech moonshine-base` chooses another), which transcribes speech so it can be searched as text. Video is indexed as image frames, chosen at scene changes, and its audio track. Until the audio models are installed, audio files and video soundtracks are found by their name and fields ([concepts](docs/concepts.md#spaces-embedders-and-transcribers)).

## Requirements

- Node 24 or later. Corepack, which ships with Node, provides pnpm.
- A platform that LanceDB and the ONNX runtime build for. Intel Macs are not one: `gidx setup` refuses with `platform_unsupported`.
- About 690 MB of disk for the image model (689,657,771 bytes). The audio models add about 385 MB: CLAP is 246,243,365 bytes and Whisper base 138,930,955 bytes.
- Optional: [FFmpeg](https://ffmpeg.org) on `PATH`, to decode audio formats other than WAV and video.

## Install

Install the command line globally, or the library in your project:

```sh
npm install -g @clockgrove/groveindex   # puts gidx on your PATH
npm install @clockgrove/groveindex      # the library, in a project
```

GroveIndex needs none of its dependencies' install scripts. With pnpm, `pnpm add @clockgrove/groveindex` stops with `ERR_PNPM_IGNORED_BUILDS` until your project declines them in `pnpm-workspace.yaml`:

```sh
printf 'allowBuilds:\n  onnxruntime-node: false\n  protobufjs: false\n' >> pnpm-workspace.yaml
pnpm add @clockgrove/groveindex
```

The installed package also puts `gidx` in `node_modules/.bin`, so `npx gidx` or `pnpm exec gidx` works there.

In a checkout, clone it and install its locked dependencies:

```sh
git clone https://github.com/clockgrove/groveindex
cd groveindex
corepack pnpm install --frozen-lockfile
alias gidx="node $PWD/src/cli.ts"
```

Node runs the TypeScript sources directly, so the command line needs no build; `pnpm build` or `pnpm pack` builds the published JavaScript into `dist/`. To keep `gidx` in new shells, add the alias to your shell profile with the clone's full path in place of `$PWD`.

## Quick start

### Try it offline in a few seconds

`--embedder scripted` is a small deterministic embedder that needs no model download. It is for trying the commands and for tests, not for real ranking.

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
1. notes/bridge  0.0492
2. notes/lantern  0.0323
```

`media` is the indexed folder, empty here, and its index lives in `media/.gidx/`. The two notes are pushed into that index with `put`, so they stay outside the folder. Each hit line is the rank, the document id and the fused score. The first write also prints a few `WARN` lines from LanceDB on stderr, one per table it creates.

### Search a real folder

```sh
gidx setup                     # once: downloads the image model and checks every file's hash
gidx setup audio               # optional, once: the CLAP and Whisper audio models
gidx index ~/photos            # embeds every image and video frame, and audio once the audio models are installed
gidx find red lantern --folder ~/photos
gidx find --like ~/photos/lantern.png --limit 5 --folder ~/photos
gidx status --folder ~/photos
```

`gidx index` prints what it did, in this form:

```text
indexed: 3 written, 0 removed, 3 images, 0 audio windows and 6 texts embedded, 0 s transcribed
```

Run it again after the folder changes. It embeds only new and changed files. An index built before `gidx setup audio` needs `gidx index --rebuild` to take the audio models. Keep only images, audio and video in the folder: every other file is read as an image.

The folder's audio files (`wav`, `mp3`, `flac`, `ogg`, `oga`, `opus`, `m4a`, `aac`, `wma`, `aif`, `aiff`, `mka`, `caf`) carry the field `media` = `audio` and are cut into 10-second mono windows at 48 kHz, each an `audio` view with its start and end. WAV decodes in GroveIndex's own code; every other format decodes through FFmpeg: the binary `--ffmpeg <path>` or `GROVEINDEX_FFMPEG` names, else `ffmpeg` on `PATH`. Video files (`mp4`, `m4v`, `mov`, `mkv`, `webm`, `avi`, `wmv`, `mpg`, `mpeg`, `ts`, `m2ts`, `mts`, `3gp`, `flv`, `ogv`; `webm` is video, not audio) carry `media` = `video`. FFmpeg keeps the frames where `select='gt(scene,X)'` holds (`--scene-threshold`, default 0.4) and at least one frame every `--frame-every` seconds (default 10); each frame is an image view from its `showinfo` time to the next kept frame's. The audio track goes through the same audio windows, CLAP and the transcriber, in the video's timeline. Without FFmpeg, audio other than WAV and all video are indexed by their text and fields, and decoded at the next `gidx index` once FFmpeg is found; `gidx status` lists the decoders this machine decodes the folder with, also under `--remote`, and names a missing FFmpeg. With the default `siglip2`, gidx adds the CLAP audio space and the speech transcriber, each once all of its files are in the models folder (`gidx setup audio`). The speech model is `gidx setup audio --speech whisper-base|whisper-large-v3-turbo|moonshine-base` (default `whisper-base`), recorded in the models folder. `--language <code>` names the collection's speech language; without it Whisper detects the language per document. Moonshine base is English-only. `gidx find` prints each hit's moment (`transcript 0:10.0–0:15.0`), and `--like` takes an audio file as an `{ audio }` example, decoded as the folder's audio is.

The [command-line guide](docs/cli.md) covers every command and option.

## Use it from TypeScript

```ts
import { loadSiglip2, openIndex, setupModel } from "@clockgrove/groveindex";

const modelsDir = ".models";
await setupModel({ modelsDir }); // downloads once, then only checks the files

const index = await openIndex({
  backend: "local",
  dir: ".index",
  collection: "notes",
  embedder: await loadSiglip2(modelsDir),
  fields: { topic: "string", tags: "strings" },
});

await index.put({
  id: "lantern",
  markdown: "# Red lantern\n\nA paper lantern glowing at the night market.",
  fields: { topic: "light", tags: ["night", "market"] },
});

const { hits } = await index.find({ words: "lantern at the market", where: ["tags=night"] });
for (const hit of hits) console.log(hit.rank, hit.id, hit.score.toFixed(4));
```

Besides `markdown`, a document can carry `bytes` (base64) with `mediaType`, a `file`, or `document`, a canonical document in GroveConvert's format (see [docs/documents.md](docs/documents.md)), with `assetBytes`, the base64 bytes of its extracted assets by asset id. Text bodies may be `text/markdown`, `text/plain`, `application/json`, `text/csv`, `text/vtt` or `application/x-subrip`. A text body becomes a canonical document whose markdown is split into anchored views, so a hit names its page, section or moment; GroveIndex keeps no copy of a pushed file. A hit's provenance lists `sourcePath` (a pushed `file`, on the index's machine), `sha256`, `size`, `mediaType` and `converter`.

To run it without the model, drop the `setupModel` line and pass `new ScriptedEmbedder()` (also exported) as `embedder`. It then prints `1 lantern 0.0328`. The [recipes](docs/recipes.md) index your own catalog, serve an index and search public images. Public images, sounds and videos are searched apart from the index with `searchPublic({ words, media?, example?, providers?, limit?, licences? }, { embedder, audioEmbedder?, ffmpeg?, providers: publicProviders() })`.

## Use a hosted embedder

GroveIndex can also embed through a hosted service, a paid embedder that only the caller names. On the command line it is `--embedder <route>/<vendor>/<model>` (for example `openai/openai/text-embedding-3-small`) with exactly one of `--embedder-key-env <NAME>`, the variable that holds its key, and `--embedder-profile <name>`, the AWS profile for a `bedrock` embedder, and optionally `--dimension <n>` and `--region <region>` (required for `bedrock`); `gidx find --embed-query` also sends the query to it. From TypeScript:

```ts
import { hostedEmbedder } from "@clockgrove/groveindex";

const embedder = hostedEmbedder({
  route: "voyage",
  vendor: "voyage",
  model: "voyage-3.5",
  key: { keyEnv: "VOYAGE_API_KEY" }, // the variable's name, never the key
  dimension: 512, // optional, from the model's allowed dimensions
  region: "us-east-1", // bedrock only, required there
});
await index.find({ words: "red lantern", embedQuery: true });
```

A `bedrock` embedder takes a Bedrock API key from a variable, or on `bedrock` only a profile of the AWS shared config and credentials files, signed with SigV4. The region is required:

```ts
const bedrock = hostedEmbedder({
  route: "bedrock",
  vendor: "amazon",
  model: "amazon.nova-2-multimodal-embeddings-v1:0",
  key: { profile: "work" }, // or { keyEnv: "BEDROCK_API_KEY" }
  region: "us-east-1",
  dimension: 1024, // 3072 by default
});
```

The models on `bedrock` (vendor `amazon`) and their dimensions, the default first:

- `amazon.titan-embed-image-v1`: text and images; 1024, 384, 256.
- `amazon.nova-2-multimodal-embeddings-v1:0`: text, images, documents, audio and video; 3072, 1024, 384, 256.
- `amazon.titan-embed-text-v2:0`: text; 1024, 512, 256.

Any other dimension fails as `invalid_input` before any request. The client is given the region, the endpoint (the `baseURL` when given, else `bedrock-runtime.<region>.amazonaws.com`) and the retry settings explicitly, so the SDK's default credential chain, `AWS_BEARER_TOKEN_BEDROCK`, `AWS_ACCESS_KEY_ID`, `AWS_PROFILE`, `AWS_REGION` and the endpoint variables are never used. `describe()` shows `hosted.keyEnv` or `hosted.profile`, never a credential. Nova reads images as PNG, JPEG, GIF or WebP, audio as MP3, WAV or OGG, and video as MP4, MOV, MKV, WebM, FLV, MPEG, WMV or 3GP, from the bytes; another format fails as `invalid_input`. Video is embedded with its audio and picture combined. Documents are not a view kind GroveIndex indexes on its own (they become text views); a hosted embedder whose model takes documents offers `embedDocuments(pages)` for page images, and `hosted.inputs` lists `document`. Nova 2 is priced from https://aws.amazon.com/bedrock/pricing/ (on-demand, US East): $0.135 per 1M text tokens, $0.00006 per image, $0.0006 per document page image, $0.00014 per second of audio and $0.0007 per second of video.

To search long text and transcripts by meaning while images stay in the local space, keep the local `embedder` and add the hosted one to `spaces`: `spaces: [hostedEmbedder({ route: "openai", vendor: "openai", model: "text-embedding-3-small", key: { keyEnv: "OPENAI_KEY" } })]`, or `--space openai/openai/text-embedding-3-small --space-key-env OPENAI_KEY`. It gets `text` and `transcript` views and each document's text; a find by words (with `embedQuery: true` or `--embed-query`) ranks them beside full text and images. `status({ checkDrift: true })` or `gidx status --check-drift` embeds a stored canary text again and reports each hosted space's cosine to the first, `null` when none is stored yet.

Its id is `<route>/<vendor>/<model>`, and its revision holds the model's version, the dimension and the dtype. Under a paid embedder (`embedder.paid`), a query embeds nothing unless `embedQuery: true` is passed: words rank by full text and an example image's vector is found by its content hash. A variable that is unset or empty fails as `credential_missing`, and so does a key the service rejects, with `details.status` and a hint that names the variable; other failures of the service are `remote_failed`, with `details.status` when it answered; a 429 that outlasts the SDK's retries fails as `rate_limited`, with `retryAfterMs` when the service says; a vector whose length is not the declared dimension fails as `embedder_changed`. `pending()` reports the units a sync would send and their `price` in US dollars: texts, and their tokens when the embedder was given the model's tokenizer as `countTokens`; images, and their pixels read from the image headers; audio and video clips, and their seconds, from each view's time anchor, else from the WAV or MP4, MOV or M4A headers. The price is `"unknown"` where the vendor publishes none or a unit it is priced by was not counted; it is never an estimate. The prices are in `src/hosted/prices.json`, each row with its source URL; `node scripts/check-prices.ts` checks them by hand against the live pages.

The `twelvelabs` route needs `twelvelabs-js@1.3.8` installed beside GroveIndex, an optional peer; without it a sync fails as `dependency_missing` with the install command. Its models are `marengo3.0` (audio and video as jobs; text and images in one request) and `marengo3.5` (images, audio and video as jobs; text through multi-input). Indexing sends each job input as an embedding task and records the task id in the index before it waits. It polls every `jobs.pollIntervalMs` (default 5000) for up to `jobs.timeoutMs` (default one hour) per sync. Each segment a task returns becomes its own row of the view's kind, named `<view>#s<n>.<i>` and anchored `startS` and `endS`, offset by the view's own start; the view's own row stays. A sync that stops, or that outlasts the wait and fails as `remote_failed`, leaves the id recorded, and the next sync polls it instead of sending the media again. A task that failed fails the sync as `remote_failed` with the vendor's reason, and the next sync submits it again. Finished results are kept with the vector cache, so the same content is not sent twice.

A hosted embedder sends its route the key from the variable named and the inputs it embeds. Indexing sends each changed view of a kind the space takes (a document's views are of five kinds: `image`, `audio`, `video`, `transcript` and `text`). A query is sent only with `embedQuery`, `--embed-query` or the MCP `find` flag `embedQuery`; otherwise words rank by full text and examples by content hash. Public search (`gidx public`, `find_public`, `searchPublic`) refuses a hosted embedder unless asked the same way, since it would send the words, every thumbnail and the example image. `pending()` sends nothing. Per route:

- `gateway`: texts only, to the Vercel AI Gateway (`ai-gateway.vercel.sh`). Every request sets the Gateway's `zeroDataRetention` and `disallowPromptTraining` options and pins no host, so the Gateway sends it to a host that serves the model with zero data retention, which may be another than the model's maker (such as Azure for OpenAI's models, Vertex for Google's and Bedrock for Cohere's). A model that no Gateway host serves with zero data retention is not offered on this route.
- `openrouter`: texts, and image, audio and video bytes for the kinds the model takes, to `openrouter.ai`, with `dimensions` unless the catalog lists one fixed size. The one provider [docs/openrouter.md](docs/openrouter.md) lists as pinned is sent with fallbacks off; for many models it is a host other than the model's maker.
- `openai`: texts to `api.openai.com`; `google`: texts, image bytes, and audio and video clips as inline bytes, to `generativelanguage.googleapis.com`; `mistral`: texts, and image bytes (data URIs) for `mistral-multimodal-embed`, to `api.mistral.ai`.
- `bedrock`: texts, image bytes, and for Nova document page images, audio and video bytes to `bedrock-runtime.<region>.amazonaws.com` (or the caller's `baseURL`), with the key from the variable named or the named profile's signature. It runs on `@aws-sdk/client-bedrock-runtime`, an optional peer dependency pinned at exactly 3.1194.0 that you install to use the route (a named profile also needs `@aws-sdk/credential-provider-ini` at exactly 3.974.2). It calls `InvokeModel` once per input, at most 4 calls at once per embedder, and the SDK's retries apply.
- `cohere`: texts and image bytes (data URIs) to `api.cohere.com`; `voyage`: texts, and image bytes (data URIs) for the multimodal models, to `api.voyageai.com`; `jina`: texts and image bytes to `api.jina.ai`.
- `twelvelabs`: texts, image bytes, audio and video to `api.twelvelabs.io`, media as embedding tasks.

OpenAI, Google, Cohere and Voyage document no per-request retention or training option for embeddings, so none is sent; their account or organisation settings govern it.

The `gateway`, `google`, `cohere`, `voyage` and `openai` routes go through the AI SDK (`bedrock` runs on the AWS SDK, above, and `openrouter` on OpenRouter's SDK, below). Its packages are optional peer dependencies pinned exactly: `ai` 7.1.1, `@ai-sdk/gateway` 4.0.163, `@ai-sdk/google` 4.0.146, `@ai-sdk/cohere` 4.0.101, `@ai-sdk/openai` 4.0.141 and `voyage-ai-provider` 5.0.0. Install `ai` and the one your route needs, for example `npm install ai@7.1.1 @ai-sdk/google@4.0.146`. A route whose package is missing fails as `dependency_missing`, and its details name the package, the version and the install command. The `mistral` route goes through Mistral's official SDK, `@mistralai/mistralai` 4.2.0, also an optional peer dependency, and `jina` goes over plain fetch to Jina's REST API. Models:

- `google`: `gemini-embedding-2` (text, image, audio, video; 3072, or 768 or 1536) and `gemini-embedding-001` (text).
- `cohere`: `embed-v4.0` (text, image), `embed-v5.0-pro` and `embed-v5.0-fast` (Cohere's v5.0; text, image; 2048, or 256, 512, 768, 1024 or 1536) and `embed-english-v3.0`.
- `voyage`: `voyage-multimodal-3.5` (text, image; 1024 only), `voyage-multimodal-3`, `voyage-3.5`, `voyage-3.5-lite` and `voyage-4` (text).
- `openai`: `text-embedding-3-small` and `text-embedding-3-large` (text).
- `mistral`: `mistral-embed` (text; 1024) and `mistral-multimodal-embed` (text, image; 1024). Mistral's reference documents no video input for embeddings.
- `jina`: `jina-embeddings-v4` (text, image; 2048, or 128, 256, 512 or 1024) and `jina-clip-v2` (text, image; 1024, or 64, 128, 256, 512 or 768).
- `gateway`, text only: OpenAI `text-embedding-3-small` and `-large`, Google `gemini-embedding-001` and `gemini-embedding-2`, Mistral `mistral-embed` and Cohere `embed-v4.0`. No Gateway host serves Voyage's models with zero data retention, so they are reached through the `voyage` route. The gateway route sends text only; whether the Gateway accepts image input for `gemini-embedding-2` is not verified.

Each SDK retries a 429 twice, honouring `retry-after`. `embedder.spent()` returns what the requests cost; see [the library reference](docs/library.md).

The `openrouter` route runs on OpenRouter's SDK, an optional peer dependency pinned to one version: install `@openrouter/sdk@1.5.261`, or the route fails as `dependency_missing` with the install command. `zdr: true` routes only to OpenRouter's zero-data-retention endpoints, and `dataCollection: "deny"` only to providers that do not collect data; on any other route either option, and `provider`, is `invalid_input`. Its models, providers and prices are listed in [docs/openrouter.md](docs/openrouter.md). `provider: "<slug>"` pins another OpenRouter provider than the one listed, and is required for a model the list does not have. `embedder.usage` holds the last 1000 successful requests, oldest first, each `{ route, vendor, model, input, count, promptTokens?, cost?, isByok? }`; `onUsage(usage)` is called with each; an error it throws reaches the caller as thrown and stops the call, with that request already in `embedder.usage`. `cost` (credits, in US dollars) and `isByok` are what OpenRouter reports, never estimated, and `spent().usd` sums `cost`; other routes record `route`, `vendor`, `model`, `input` and `count`.

## Use it from an agent

Add GroveIndex to your MCP client's configuration, with absolute paths:

```json
{
  "mcpServers": {
    "GroveIndex": {
      "command": "node",
      "args": ["/path/to/groveindex/src/cli.ts", "mcp", "--folder", "/path/to/media"]
    }
  }
}
```

The agent gets the tools `setup`, `index`, `find`, `rank`, `status`, `put` and `remove`. Add `--public` to the arguments for `find_public`, a search of openly licensed images, sounds and videos (it takes `media`), and `save_public`, which saves a hit into the folder. See [MCP server](docs/mcp.md).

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
| [Errors](docs/errors.md)                   | Every error code, its HTTP status and the fix                           |
| [OpenRouter models](docs/openrouter.md)    | OpenRouter's embedding models, their providers and prices               |
| [What leaves the machine](docs/privacy.md) | Every network call GroveIndex can make, and when                        |
| [Search bench](docs/bench.md)              | How search quality and speed are measured, and the bars they meet       |

## Get help

[Open an issue](https://github.com/clockgrove/groveindex/issues) for a bug or a question. Report a vulnerability privately, as [SECURITY.md](SECURITY.md) describes. To contribute, read [CONTRIBUTING.md](CONTRIBUTING.md).

## License

[MIT](LICENSE)
