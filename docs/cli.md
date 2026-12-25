# Command line

`gidx` indexes and searches a plain folder, and serves it over HTTP or MCP. The [README](../README.md#quick-start) shows how to install it.

## Global options

Every command takes these. Put them before or after the command name.

| Option                       | Default                                          | What it does                                                                                                                                                                                                                                                                                                                                           |
| ---------------------------- | ------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `--folder <dir>`             | the current folder                               | The folder to index. The local index goes in it.                                                                                                                                                                                                                                                                                                       |
| `--index <dir>`              | `<folder>/.gidx`                                 | The local index's folder, as a path.                                                                                                                                                                                                                                                                                                                   |
| `--collection <name>`        | `default`                                        | The collection to use.                                                                                                                                                                                                                                                                                                                                 |
| `--server <url>`             | none                                             | Use a GroveIndex server instead of the local index.                                                                                                                                                                                                                                                                                                    |
| `--server-key-env <name>`    | `GROVEINDEX_API_KEY`                             | The environment variable that holds the server's API key.                                                                                                                                                                                                                                                                                              |
| `--models <dir>`             | see below                                        | Where the models are kept.                                                                                                                                                                                                                                                                                                                             |
| `--device <mode>`            | `GROVEINDEX_DEVICE` or `auto`                    | Local inference device (`auto` or `cpu`).                                                                                                                                                                                                                                                                                                              |
| `--state <dir>`              | see below                                        | GroveIndex's state directory: the podcast feed cache, web captures and the browser choice.                                                                                                                                                                                                                                                             |
| `--embedder <name>`          | `siglip2`                                        | `siglip2`, `scripted` for an offline deterministic embedder (tests and demos), or a hosted `<route>/<vendor>/<model>`.                                                                                                                                                                                                                                 |
| `--embedder-key-env <name>`  | none                                             | The environment variable that holds the hosted embedder's key. Exactly one of this and `--embedder-profile`.                                                                                                                                                                                                                                           |
| `--embedder-profile <name>`  | none                                             | The AWS profile for a `bedrock` embedder, in place of a key variable.                                                                                                                                                                                                                                                                                  |
| `--embedder-dimension <n>`   | the model's                                      | The hosted embedder's vector dimension.                                                                                                                                                                                                                                                                                                                |
| `--embedder-region <region>` | none                                             | The hosted embedder's region. Required for `bedrock`.                                                                                                                                                                                                                                                                                                  |
| `--text-url <url>`           | none                                             | OpenAI-compatible base URL for the [local text model](hosted.md#local-model-servers), for example `http://127.0.0.1:11434/v1`. Requires `--text-model`.                                                                                                                                                                                                |
| `--text-model <name>`        | none                                             | Model served at `--text-url`. Replaces the Bekko passage encoder for documents, transcripts and queries.                                                                                                                                                                                                                                               |
| `--text-key-env <name>`      | none                                             | Environment variable holding the text server's bearer key.                                                                                                                                                                                                                                                                                             |
| `--text-dimension <n>`       | detected                                         | Expected vector length. Supply it to skip the dimension probe.                                                                                                                                                                                                                                                                                         |
| `--allow-public-text`        | off                                              | Permit sending text outside localhost, loopback and private IP literals. See [privacy](privacy.md).                                                                                                                                                                                                                                                    |
| `--space <name>`             | none                                             | Add one hosted space beside the image and text one, as `<route>/<vendor>/<model>`. Local index only. Needs `--space-key-env`.                                                                                                                                                                                                                          |
| `--space-key-env <name>`     | none                                             | The environment variable that holds the hosted space's key.                                                                                                                                                                                                                                                                                            |
| `--space-dimension <n>`      | the model's                                      | The hosted space's vector dimension.                                                                                                                                                                                                                                                                                                                   |
| `--space-region <region>`    | none                                             | The hosted space's region (`bedrock`).                                                                                                                                                                                                                                                                                                                 |
| `--reranker <name>`          | `none`                                           | What reorders the best hits of a words search: `none`, `bundled` for the local model, or a [hosted reranker](models.md#hosted-rerankers), as `<route>/<vendor>/<model>`. Local index only.                                                                                                                                                             |
| `--reranker-key-env <name>`  | By route                                         | The environment variable that holds the hosted reranker's key: by default `AI_GATEWAY_API_KEY`, `OPENROUTER_API_KEY` or `CLOUDFLARE_API_TOKEN`. The `cloudflare` route also reads `CLOUDFLARE_ACCOUNT_ID` and `CLOUDFLARE_GATEWAY_ID`.                                                                                                                 |
| `--ffmpeg <path>`            | `GROVEINDEX_FFMPEG`, then `ffmpeg` on `PATH`     | The FFmpeg binary for video and for audio other than WAV.                                                                                                                                                                                                                                                                                              |
| `--scene-threshold <x>`      | `0.4`                                            | The scene-change threshold for video frames, above 0 and below 1. Higher keeps fewer frames.                                                                                                                                                                                                                                                           |
| `--frame-every <seconds>`    | `10`                                             | The longest gap between kept video frames, so a still shot still yields frames.                                                                                                                                                                                                                                                                        |
| `--language <code>`          | detected per document                            | The language of the collection's speech, such as `fr`. Without it, Whisper detects each recording's. A language the speech model does not know is reported, and its words are not indexed.                                                                                                                                                             |
| `--speech <id>`              | the recorded choice, else `parakeet-tdt-0.6b-v3` | The [speech model](models.md#the-language-of-recordings): `parakeet-tdt-0.6b-v3`, for English and other European languages, or `whisper-large-v3-turbo` for any other. At `gidx setup` it records the choice in `<models>/speech.json` and installs that model; on other commands it picks the model for that run.                                     |
| `--allow-retention`          | off                                              | Let a hosted model run under its provider's retention terms (`"provider-terms"`): the hosted embedder (`--embedder`), the hosted space (`--space`), the hosted converters `index --convert-with` names and the capture service `index --capture-with` names. Without it, a hosted model that needs it fails with a message naming `--allow-retention`. |
| `--no-embed-words`           | words are sent                                   | Never send a search's words to a hosted embedder unless the request asks (`--embed-query`). `GROVEINDEX_EMBED_WORDS=false` does the same for `gidx serve`.                                                                                                                                                                                             |
| `--json`                     | off                                              | Print JSON. Errors go to stderr as JSON.                                                                                                                                                                                                                                                                                                               |
| `-V`, `--version`            |                                                  | Print the version.                                                                                                                                                                                                                                                                                                                                     |
| `-h`, `--help`               |                                                  | Print help, for `gidx` or one command.                                                                                                                                                                                                                                                                                                                 |

By default local models try CUDA on Linux x64, DirectML on Windows x64 or CoreML on macOS arm64 and use CPU elsewhere. A provider failure produces a warning and a CPU retry. Run `gidx --device cpu index` to force CPU once or set `GROVEINDEX_DEVICE=cpu` for subsequent commands. The flag takes precedence, so `--device auto` restores automatic selection for one command.

The state directory is the first of: `--state`, `$GROVEINDEX_STATE`, `$XDG_CACHE_HOME/groveindex`, `%LOCALAPPDATA%\groveindex` on Windows, and `~/.cache/groveindex`. The models folder is the first of: `--models`, `$GROVEINDEX_MODELS`, and `models` in `$GROVEINDEX_STATE` or the default state directory (`--state` moves only the feed cache, the web captures and the browser choice).

With the default `siglip2`, the local index uses SigLIP 2 for images and [Bekko](models.md) for document and transcript passages. With `--reranker bundled`, a MiniLM cross-encoder [reranks](concepts.md#how-a-search-ranks) the first ten documents of a local words search before applying the limit. Run `gidx setup` and rebuild indexes created without the text space.

Use `--text-url` and `--text-model` together on a local index. They cannot be combined with `--server` or a hosted text space. Repeat the options for indexing, searching and `gidx mcp`. Rebuild with `gidx index --rebuild` when switching encoders.

Adding a hosted `--space` that accepts text cuts [passages by characters](documents.md#views), for both cost estimates and indexing. In that configuration, SigLIP 2 continues to embed text alongside the hosted space and the CLI leaves out Bekko. `--reranker bundled` is refused beside a hosted embedder or space: use `none` or a hosted reranker.

Each command that opens the local index also adds the CLAP audio space and the chosen speech model as transcriber, each once all of its files are in the models folder (`gidx setup`). `--embedder scripted` adds a scripted audio space and transcriber instead, so audio commands can be tried offline.

## Commands

| Command                       | What it does                                                        |
| ----------------------------- | ------------------------------------------------------------------- |
| `gidx setup`                  | Install and verify the whole local baseline                         |
| `gidx index [folder]`         | Bring the index up to date with the folder                          |
| `gidx find [words...]`        | Find documents by words, example files, indexed documents, or a mix |
| `gidx outliers <ids...>`      | Order documents by distance from the rest, most distant first       |
| `gidx warm`                   | Open existing tables and load query models                          |
| `gidx status`                 | Show the index's state                                              |
| `gidx collections`            | List an index's collections                                         |
| `gidx put [file]`             | Index documents you hand over, by id                                |
| `gidx job <id>`               | Follow, pause, resume or cancel an ingest job                       |
| `gidx reindex`                | Change a server's embedder without a gap                            |
| `gidx patch [ids...]`         | Set declared fields on documents of any origin                      |
| `gidx remove [ids...]`        | Remove documents you put, or the whole collection                   |
| `gidx erase`                  | Delete every copy of removed documents now                          |
| `gidx find-public <words...>` | Search public images, sounds and videos, ranked on this machine     |
| `gidx save-public <hit>`      | Copy one public hit into the folder, then index it                  |
| `gidx keys new`               | Create a bearer key and server entry                                |
| `gidx signing-keys new`       | Create an Ed25519 pair                                              |
| `gidx metrics-keys new`       | Create a credential for a server's [metrics](operations.md#metrics) |
| `gidx token`                  | Mint a [signed read token](access.md#signed-tokens) offline         |
| `gidx get <id>`               | Read one stored document                                            |
| `gidx list`                   | Page through stored documents                                       |
| `gidx serve`                  | Serve an index over HTTP, with MCP at `/mcp`                        |
| `gidx adopt`                  | After a lost disk, take over an index's copy in a bucket            |
| `gidx snapshot`               | Have a server keep the present state of its index                   |
| `gidx snapshots`              | List a server's snapshots, or delete one                            |
| `gidx restore`                | Set a server's index back to a snapshot                             |
| `gidx mcp`                    | Run the MCP server over stdio                                       |

### gidx setup

```sh
gidx setup                                  # the whole local baseline
gidx setup --json                           # the same, as JSON
gidx setup --speech whisper-large-v3-turbo  # for speech in a language other than the European ones
gidx setup --no-local-models                # FFmpeg and the browser alone, for a hosted embedder
gidx setup --channel chrome                 # capture web pages with an installed Chrome
gidx setup --connect ws://host:3000/        # a Playwright browser server
gidx setup --cdp http://host:9222           # Chrome DevTools Protocol
```

`gidx setup` takes no target. It installs and verifies every piece of the local baseline in the models folder, and a second run downloads nothing when every piece is present and verified. Each piece is pinned by version and sha256, and checked on install.

| Piece      | What                                                                                                         | Version                                                            | Size                                                                                                                                       | Downloads from                                                                                                                                                                      |
| ---------- | ------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `siglip2`  | SigLIP 2 image and text model                                                                                | `onnx-community/siglip2-base-patch16-224-ONNX`, at a pinned commit | 689,657,771 bytes                                                                                                                          | `huggingface.co` and its CDN (such as `us.aws.cdn.hf.co`, `cas-bridge.xethub.hf.co`); else this repository's GitHub releases (`github.com`, `release-assets.githubusercontent.com`) |
| `text`     | Bekko text model                                                                                             | `hotchpotch/bekko-embedding-v1-a25m`, at a pinned commit           | 233,712,076 bytes                                                                                                                          | `huggingface.co` and its CDN (such as `us.aws.cdn.hf.co`, `cas-bridge.xethub.hf.co`); else this repository's GitHub releases (`github.com`, `release-assets.githubusercontent.com`) |
| `reranker` | MiniLM cross-encoder                                                                                         | `Xenova/ms-marco-MiniLM-L-6-v2`, at a pinned commit                | 23,856,961 bytes                                                                                                                           | the same hosts                                                                                                                                                                      |
| `clap`     | CLAP audio and text model                                                                                    | pinned commit                                                      | 246,243,365 bytes                                                                                                                          | the same hosts                                                                                                                                                                      |
| `speech`   | the speech model `--speech` names: Parakeet TDT 0.6B v3 with Silero VAD (default), or Whisper large-v3-turbo | pinned commits                                                     | Parakeet 671,607,391 plus Silero VAD 1,807,522 = 673,414,913 bytes; Whisper 2,991,020,839 bytes                                            | `huggingface.co` and its CDN                                                                                                                                                        |
| `ffmpeg`   | the FFmpeg build for this platform, unpacked                                                                 | 9.1                                                                | linux-x64 145,953,296; linux-arm64 121,894,384; macOS arm64 66,848,272; Windows x64 110,590,976 bytes (a 29 to 120 MB download)            | `github.com` (BtbN/FFmpeg-Builds releases for Linux, GyanD/codexffmpeg releases for Windows), served by `release-assets.githubusercontent.com`; `ffmpeg.martin-riedl.de` for macOS  |
| `browser`  | the Chromium headless shell, into `<models>/browsers`                                                        | Chrome for Testing 161.0.8219.4 (Playwright revision 1260)         | on disk: linux-x64 304,187,483; linux-arm64 300,806,374; macOS arm64 220,507,190; Windows x64 339,175,159 bytes (a 108 to 146 MB download) | `cdn.playwright.dev`, which redirects to `storage.googleapis.com` or `playwright.download.prss.microsoft.com`                                                                       |

Recordings are taken to be in English by default. The default speech model also covers other European languages; for any other language run `gidx setup --speech whisper-large-v3-turbo`, then `gidx index`, which hears the recordings already indexed again. Setup lists each speech model with its size and languages, and [The language of recordings](models.md#the-language-of-recordings) says more.

Everything comes to about 2.3 GB on disk, or 4.6 GB with Whisper. The `speech` piece reports the chosen model's title, revision, bytes and path in `gidx status --json` and in the MCP `setup` and `status` output as `pieces.speech`. The browser's executable is pinned by sha256 per platform and checked after install. Windows x64 FFmpeg is also used on Windows on Arm. The Linux build is under the LGPL, and the macOS and Windows builds are under the GPL. The installed FFmpeg is used when no FFmpeg is on `PATH` and none is named (`--ffmpeg`, `GROVEINDEX_FFMPEG`). When one is named and exists, setup does not install its own, and the `ffmpeg` piece reports the named one. A model file is downloaded from Hugging Face, and when that host fails, from the mirror on this repository's GitHub releases. The speech models have no mirror. A file already present with the right hash is skipped. On an Intel Mac, setup is refused with `platform_unsupported`.

`--json` prints one object:

```json
{
  "ready": true,
  "pieces": {
    "siglip2": {
      "installed": true,
      "version": "...",
      "bytes": 689657771,
      "title": "SigLIP 2 image and text model",
      "hosts": ["huggingface.co", "github.com"],
      "path": "..."
    },
    "text": {
      "installed": true,
      "version": "44f0b8af0f487acd0ccf1a7cb7ae7a29a6dfc09c",
      "bytes": 233712076,
      "title": "Bekko text model",
      "hosts": ["huggingface.co", "github.com"],
      "path": "..."
    },
    "reranker": {
      "installed": true,
      "version": "a09144355adeed5f58c8ed011d209bf8ee5a1fec",
      "bytes": 23856961,
      "title": "MiniLM cross-encoder",
      "hosts": ["huggingface.co", "github.com"],
      "path": "..."
    }
  }
}
```

`pieces` has one entry for each piece in the table. `ready` is true when every piece is installed and verified.

`--channel <name>`, `--connect <ws-endpoint>` and `--cdp <url>` choose the browser that [web indexing](#index-web-pages) captures with, and the headless shell is installed either way. `--channel chrome` uses an installed Chrome, `--connect` a Playwright browser server and `--cdp` a Chrome DevTools Protocol endpoint; the last two are remote browsers. The choice is recorded in `<state>/web/browser.json`, and `gidx index` and `gidx mcp` use it; `gidx setup` with none of the three, and the MCP `setup` tool, keep the recorded choice; delete that file to capture with the headless shell again. An unreachable browser is `browser_missing`.

After setup, video and audio other than WAV are indexed with the installed FFmpeg; nothing is fetched while indexing. Scanned PDFs and images (`png`, `jpg`, `jpeg`, `webp`, `gif`) are read by OCR in English on this machine with no setup: GroveConvert's install carries the OCR data.

Once installed, the audio models are used by every command that opens the local index. An index built before they were installed needs `gidx index --rebuild`. Speech is transcribed in the language `--language` names; without it, Whisper detects each recording's language from its first 30 seconds.

### gidx index

```sh
gidx index ~/photos
gidx index ~/photos --rebuild    # embed everything again, or recover a damaged index
```

The folder argument does the same as `--folder`. With `--server`, the command waits for the [jobs](server.md#ingest-jobs) the server queued, prints each document that failed and then exits 1; `--no-wait` prints the job ids instead. GroveIndex skips Git LFS v1 pointer files and prints a line such as `left out: lamps/lantern.png (lfs_pointer)`. With `--json`, the result lists these files in `leftOut`, each with its relative `path` and `reason` of `"lfs_pointer"`. GroveIndex does not fetch LFS content. Once the real files replace the pointers, run `gidx index` again to index them.

A file whose content cannot be read, such as a damaged recording or an unsupported type, does not stop the run or change the exit code. It is indexed by its name and fields. A file that is gone or can't be opened when its turn comes, or a recording that is replaced while it is read, is reported as changed. What the index held of it stays, and the next run reads it again. A recording in a language the speech model does not know keeps its sound too, and only its words are left out. On a processor without VNNI instructions Whisper can miss speech that repeats: what it heard is indexed, and the run lists the recording. The command prints how many there are and the first 10, as lines such as `not fully read: talks/keynote.mp3 (…)`. With `--json`, the result lists them all in `unread`, each with its `id`, `code` and `message`. A file is reported when it is new or changed, and with `--rebuild`. A file left unread because the [parser sandbox](server.md#ffmpeg-sandbox) could not start is tried again by the next run. An FFmpeg that cannot start stops the run.

Each remaining non-hidden file in the folder and its subfolders is a document:

- Its id is its path relative to the folder, `/`-separated, such as `lamps/lantern.png`.
- Its fields are `folder` (the subfolder, `""` at the top), `name`, `ext` (lower case, no dot), `size` (bytes) and `media` (`image`, `audio` or `video`). There is nothing to configure.
- Files and folders whose names start with a dot are left out, and `gidx status` counts them. What a counted folder holds is not looked at.
- A file [`gidx save-public`](#gidx-save-public) wrote also has the fields `provider`, `licence`, `licenceVersion`, `licenceUrl`, `attribution`, `landing`, `creator` and `mediaUrl`, read from the hidden sidecar `.<file>.public.json` beside it, and a saved video's poster has `media` `video`. Each is present only when the hit reported it.
- Its text is its string fields, so words in a path match.
- Its version is its size and modification time, plus a hash of the sidecar contents when present.

To add fields to any file, put a JSON object beside it in `.<file>.public.json`, including the full filename and extension after the leading dot. This is the same rule [`gidx save-public`](#gidx-save-public) uses. For example, beside `desk.png` put `.desk.png.public.json` containing:

```json
{ "tempo": 120, "tag": ["desk", "lamp"], "available": false, "colour": "red" }
```

Run `gidx index` in that folder, then `gidx find desk --where 'tempo>=100' --where tag=lamp`. A string array matches any of its members. Strings, finite numbers and booleans also work, for example `--where available=false`. Run `gidx index` again after editing or deleting the sidecar to refresh or remove its fields.

Field names start with an ASCII letter and continue with letters, digits or underscores. Fixed columns and the `vec_` prefix are reserved. Sidecars cannot replace `folder`, `name`, `ext`, `size` or `media`. The file and its valid fields are still indexed. In `gidx index --json`, `leftOut` lists each omission by file `id`, `field` when applicable and `reason` (`invalid_json`, `invalid_value`, `invalid_field` or `reserved_field`).

A saved poster keeps `media` set to `video` while it stays under `public/<provider>/` and its sidecar matches the exact JSON format written by `gidx save-public`. For every provider, `gidxPoster` must match the poster filename, including its extension. If the marker is missing or mismatched, or you reformat the JSON or add fields, the next index run reports `reserved_field` for `media` and uses the poster file’s own media type. Save an older hit without the marker again to restore video classification.

A file with an audio extension (`wav`, `mp3`, `flac`, `ogg`, `oga`, `opus`, `m4a`, `aac`, `wma`, `aif`, `aiff`, `mka`, `caf`) is audio. It is cut into 10-second mono windows at 48 kHz, one `audio` view each, anchored by start and end. With the audio models installed, CLAP embeds each window, and the speech model hears the whole recording and turns its speech into `transcript` views; without them, an audio file is found only by its text and fields. GroveConvert reads WAV itself and every other format through FFmpeg, run as a child process with fixed arguments. Without FFmpeg, such a file is indexed by its text and fields, and is decoded at the next `gidx index` once FFmpeg is found.

A file with a video extension (`mp4`, `m4v`, `mov`, `mkv`, `webm`, `avi`, `wmv`, `mpg`, `mpeg`, `ts`, `m2ts`, `mts`, `3gp`, `flv`, `ogv`) is video, with `media` `video`. A `ts` or `mts` file is video only when its bytes are an MPEG transport stream; TypeScript is text. FFmpeg keeps its scene-change frames (`select='gt(scene,X)'`, `X` from `--scene-threshold`), its first frame, and a frame at least every `--frame-every` seconds; `showinfo` gives each frame's time. Each kept frame is one `image` view, anchored from its time to the next kept frame's (the last to the video's end). The audio track goes through the audio path above, anchored in the video's own timeline. Without FFmpeg, a video is indexed by its text and fields, `gidx status` says FFmpeg is missing, and the video is decoded at the next `gidx index` once FFmpeg is found.

Every other file is a document. GroveConvert converts it: PDF, Word, PowerPoint, Excel, email, HTML, subtitles, CSV, Markdown, JSON, source code and plain text among others. Its words are searched, and a hit names the page, section, slide, sheet range or moment. [Documents](documents.md#documents-in-a-folder) says how the converter is chosen and what is kept. A file no converter accepts is indexed by its text and fields, and `gidx status` lists it as a warning.

`--convert-with <id>` names a converter to convert with, ahead of GroveConvert's own choice. It is repeatable. `mistral-ocr` is available: it reads its key from `MISTRAL_API_KEY` and sends the document to Mistral's service, and it runs only when named with `--allow-retention` to accept Mistral's retention terms. `--convert-with` applies to a folder only. Conversions are kept in the state directory (`--state`, `GROVEINDEX_STATE`).

Output:

```text
indexed: 3 written, 0 removed, 3 images, 0 audio windows and 3 texts embedded, 0 s transcribed
```

`gidx find` does not re-index. Run `gidx index` after the folder changes.

#### Index web pages

```sh
gidx index --url-file pages.txt
gidx index --sitemap https://example.com/sitemap.xml
```

`--url-file <file>` reads one http(s) URL per line; blank lines and lines starting with `#` are skipped. A URL keeps its fragment, so `https://app.example/#/docs/a` and `https://app.example/#/docs/b` are two pages. `--sitemap <url>` reads a urlset, or a sitemap index one level deep; commented-out entries are skipped, a namespace prefix (`<sm:url>`) is read, and a document whose root is neither `<urlset>` nor `<sitemapindex>` is refused, so it never empties the index. Either indexes those pages instead of the folder. No link is followed.

| Option            | What it does                                                                                                               |
| ----------------- | -------------------------------------------------------------------------------------------------------------------------- |
| `--ignore-robots` | Index pages that robots.txt disallows. By default robots.txt is honoured, for the user-agent token `GroveIndex`, else `*`. |
| `--rebuild`       | Also capture every page again.                                                                                             |

Each page is one document:

- Its id and `uri` are the URL.
- Its text is the page's article as markdown, or the whole page when it has no clear article, in `text` views anchored by section (`m0`, `m1`, ...).
- Its image views are `viewport` (the first screen) and `tile1` to `tileN` (the full page cut into viewport-height tiles, at most 20), at a viewport of 1280×800, in the image space. A hit's `view` names the tile, and `gidx find` prints it as `image tile2`.
- Its fields are `title`, `host`, `finalUrl` and `capturedAt`.

The pages have origin `web`. Indexing another list replaces the web pages of the index, as indexing a folder replaces its files; documents put by agents are untouched. With `--server`, pages are captured on this machine and sent to the server.

A page with a stored `ETag` or `Last-Modified` gets a conditional request, and a `304` skips its capture. Otherwise the sitemap `lastmod`, else a hash of the page's visible text, decides. The browser starts only when some page needs capture. `--embedder scripted` also captures with a scripted capture, with no browser, so offline runs need nothing installed.

Captures are kept in `<state>/web/pages/<sha256 of the URL>/`: `page.md`, `page.json`, `viewport.png` and `tileN.png`. Screenshots go nowhere else, except to a hosted embedder you pass and, with `--server`, to your server like any media.

A page that is not indexed or not captured this run is printed as `skipped: <url> (<reason>)`, with reason `robots.txt` or `HTTP <status>`. When the host fails or is busy, a page captured before stays indexed from its stored capture, with `, stored capture kept` added. The reason is then `robots.txt unavailable` (it answers `5xx` or cannot be reached), `unreachable` (the page cannot be reached or does not load in time) or `HTTP <status>` with `5xx`, `408`, `425` or `429`. The other pages go on:

```text
skipped: https://example.com/private (robots.txt)
skipped: https://example.com/busy (HTTP 503, stored capture kept)
```

With `--json`, the result is the sync result plus `skipped: [{ url, reason }]`.

##### Capture pages with a service

`--capture-with <id>` has a service capture the pages in place of a browser on this machine, for a site that blocks automated browsers or a machine that cannot run one. GroveIndex never switches between the two by itself. `context-dev` is available: [Context.dev](https://docs.context.dev), through [GroveConvert](https://github.com/clockgrove/groveconvert/blob/main/docs/capture.md), with its key in `CONTEXT_API_KEY`.

**Each captured page's address is sent to the service and can cost money.** Count first with `--dry-run`, which asks the service for nothing. Capturing needs `--allow-retention`, because the service keeps what it is sent under its own terms:

```sh
gidx index --url-file pages.txt --capture-with context-dev --dry-run
gidx index --url-file pages.txt --capture-with context-dev --allow-retention
```

```text
to capture: 12 pages with context-dev at an unknown price
```

The price is `unknown` when the service does not state one in dollars. With `--json`, `capture` has the `service`, the `pages`, their `price` and their `ids`.

- GroveIndex still reads robots.txt, and asks each page itself whether it changed. A `404` or `410` there leaves the page out, and a `5xx` keeps its earlier capture. Any other refusal, such as a `403`, does not decide: the service is asked. Such a page tells GroveIndex nothing of a change, so unless a sitemap gives it a `lastmod`, every run captures it again.
- A page that comes without a picture is indexed by its text. An address that holds a file, such as a PDF, is left out.
- Only the site's own refusal removes a page. A page the service cannot reach, or is too slow for, keeps its earlier capture.
- A refused key, a spent quota or a failing service stops the run with an error and leaves the index as it was. The pages captured by then are kept, and the next run without `--rebuild` does not pay for them again.

The reason for a skipped page is then also `<service>: <reason>`, such as `context-dev: blocked`. `gidx status` lists each service that captured pages with this state directory: `capture service context-dev: page addresses leave this machine, retention provider-terms`.

#### Podcast feeds

```sh
gidx index --feed https://example.com/feed.xml --feed https://example.org/atom.xml
gidx index --opml subscriptions.opml
```

`--feed <url>` (repeatable) and `--opml <file>` index the episodes of RSS 2.0 and Atom feeds, given by URL or listed in an OPML file, instead of the folder. The feeds are parsed with the iTunes and Podcast Index namespaces. Each run makes the feed documents match the feeds given; folder documents are untouched. Each item with an enclosure is one document:

- Its id is the feed URL, `#`, and the item's `guid` (the enclosure URL when it has none).
- Its `uri` is the episode's link, or else the enclosure URL.
- Its text is the title and the show notes as plain text.
- Its fields are `feed` (the feed's title), `published` (ISO 8601), `duration` (seconds), `enclosureType` and `media` (`audio`, `video`, or the enclosure type's first part).
- Its version is its `guid`, enclosure URL and enclosure length.

Only the feeds are fetched to list the episodes. An episode's enclosure downloads only when the index asks for that episode, streamed into a content-addressed cache at `<state>/feeds`. Feeds and enclosures are fetched with their `ETag` and `Last-Modified`, so a second run downloads nothing new. An `audio/*` enclosure takes the audio path above. A `video/*` enclosure takes the video path above; without FFmpeg it is never downloaded, and is indexed by its text and fields.

A publisher's timed `podcast:transcript` (VTT, SRT, Podcast Index JSON, or one marked `rel="captions"`) becomes the episode's `transcript` views, anchored by its cues, and the transcriber does not run on that episode. An untimed transcript (plain text or HTML) joins the episode's text, and the transcriber still runs.

Enclosures and publisher transcripts are cached in the state directory, on the machine that runs the command. With `--server`, the episodes' text, sound and frames go to that server, as a folder's do. A hosted embedder or space you name receives what it embeds.

### gidx find

```sh
gidx find red lantern                              # by words
gidx find --like photo.png                         # by an example file
gidx find --like-id lamps/lantern.png --limit 2    # by an indexed document
gidx find lamp --where folder=lamps --where 'size<16000'
gidx find notice period --passages 3               # up to three places in each document
gidx find notice period --context 4000             # the pages or sections that matched
```

| Option             | What it does                                                                                                                                                                                  |
| ------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--like <file>`    | An example image or audio file. Repeatable.                                                                                                                                                   |
| `--like-id <id>`   | An indexed document as an example. Repeatable.                                                                                                                                                |
| `--where <expr>`   | A field filter. Repeatable; all must hold.                                                                                                                                                    |
| `--limit <n>`      | The most hits to return. Default 20, or 10 with `--context`.                                                                                                                                  |
| `--passages <n>`   | Also print up to this many matching passages of each hit, 1 to 20.                                                                                                                            |
| `--context <n>`    | Also print up to this many characters of [text around the matches](concepts.md#context) of each hit.                                                                                          |
| `--embed-query`    | Also send an example image or recording to a hosted embedder, which sends it to that service. With `--allow-retention`, the index records the query under `provider-terms` before it is sent. |
| `--no-embed-query` | Send nothing of this search to a hosted embedder; its spaces are left out and each is named in a `note: <space> left out of the words (<reason>)` line (`--json`: `spacesLeftOut`).           |

Give words, `--like`, `--like-id`, or a mix. An audio example is decoded as the folder's audio is. `--like-id` needs a document with an image or audio view: a text-only document, such as a pushed markdown note, is `invalid_input`.

A `--where` expression is `<field><op><value>`, with `op` one of `=`, `!=`, `<`, `>`, `<=`, `>=`. Quote it in the shell when it holds `<` or `>`. The field is a [sidecar field](#gidx-index), a declared field or `id`, `uri`, `path` or `view`. On a `strings` field only `=` works, and means the list holds the value. `<=` and `>=` work only on number fields. On a folder index the built-in fields are `folder`, `name`, `ext`, `size` and `media`, plus the public-hit fields `provider`, `licence`, `licenceVersion`, `licenceUrl`, `attribution`, `landing`, `creator` and `mediaUrl`.

Output, one line per hit: rank, id and [score](concepts.md#how-a-search-ranks).

```text
1. lamps/lantern.png  0.7778
2. sea.png  0.0324
3. bridge.png  0.0000
```

With `--passages`, each hit is followed by one indented line per passage: its kind, where it lies, and its text. With `--context`, the text around the matches follows, indented.

A hit whose best view is anchored also shows that view's kind and moment, such as `transcript 0:10.0–0:15.0` for an audio file in an index with a transcriber.

`note: there are more hits; raise --limit.` follows the hits when the limit left some out.

``note: the index is stale; run `gidx index`.`` follows the hits when an index was built from a folder and that folder changed since the last run, or when a folder build never finished. An index filled only by `put`, and the answer to a filtered key or token, get no note. See [what is compared](concepts.md#sync-and-freshness).

### gidx outliers

```sh
gidx outliers a.png b.png c.png
```

Orders the given documents by the distance of each from the rest, most distant first. Use it to find the odd one out in a set. Prints `id  distance` per line.

Only documents with an image or audio view count. An id that is not indexed, or a text-only document, is skipped. With fewer than three such documents the ranking is empty, and the command prints a blank line.

### gidx warm

```sh
gidx warm --index ./my-index
GROVEINDEX_API_KEY=change-me gidx --server http://127.0.0.1:7700 warm
```

Opens existing tables and loads the query models for the selected collection. Use `--server` to warm the running server before sending traffic. Local handles and models last only for the CLI process. See [warm-up and health](server.md#warm-up-and-health) for readiness checks.

### gidx status

```sh
gidx status
```

```text
collection: default
backend: local
embedder: siglip2-base <revision>
documents: 3
fresh: true
builtFrom: {"head":"","at":"<time of the last index>"}
baseline siglip2: installed
baseline text: installed
baseline reranker: installed
baseline browser: missing (run gidx setup)
local text: Bekko text model 44f0b8af0f487acd0ccf1a7cb7ae7a29a6dfc09c
retention embedder openrouter/google/gemini-embedding-2: zero
```

`gidx status` shows the last recorded [execution provider](models.md#hardware-acceleration) for each local model. Both `--json` and MCP `status` return a `providers` map with `null` for an unknown provider. Parakeet and Silero mark accelerator requests as `(requested, unverified)` because Sherpa can silently switch to CPU.

There is one `baseline <piece>: installed|missing (run gidx setup)` line per piece of the [local baseline](#gidx-setup). Through `--server` these lines, and the baseline's `local text` and `speech model` lines, are left out, because the server uses its own models. `--json` carries the same object that `gidx setup --json` prints, as `baseline`, also through `--server`.

There is one `retention embedder <id>: <terms>` or `retention converter <id>: <terms>` line per hosted embedder (space) and hosted converter the index used, with the terms (`zero` or `provider-terms`) that applied; once any run or query (a `gidx find` whose words or example went to the hosted embedder) sent data under `provider-terms`, the record stays `provider-terms` while the index holds that embedder's vectors, a rebuild included. `--json` carries `retention: [{ kind: "embedder" | "converter", id, retention }]`, absent when the index used no hosted model.

For an index built with `--text-url`, `gidx status --json` and the MCP `status` tool report the recorded endpoint under `localEndpoint`, with `host`, `model`, `dimension` and `local`. The installed baseline describes the files on disk even when another model embeds text.

`gidx status --check-drift` embeds the canary text again in each hosted space and prints `drift <space>: cosine <n>`, or `drift <space>: no canary stored yet` (nothing is sent then). `--json` carries `drift`.

It also lists the decoders on this machine, also under `--server`: `decoder wav: built in`, and `decoder ffmpeg:` with its path, or `missing` with the formats that are then indexed by text and fields (video and every audio format but WAV).

A folder index's status also lists its conversions, each only when there is one:

- `converter <id>: missing <peer>@<version> (install: <command>)`: a converter that would improve results but cannot run here;
- `warning <id>: <code>: <message>`: a file's conversion warning or failure;
- `stale <id>: <reason>: <message>`: a conversion whose converter has a newer revision (`converter_revised`).

### gidx collections

```sh
gidx collections
gidx collections --index ./my-index
```

Lists the collections of the local index (`--index`, default `<folder>/.gidx`), or with `--server` the server's, loading no model. Each line is `<name>  <documents> documents  spaces <id>@<revision>[, ...]  builtFrom <{"head","at"} as JSON>|none`, or `no collections`. `--json` prints `{"collections":[...]}`, each entry `{ name, spaces, documents, builtFrom }`.

### gidx put

```sh
gidx put note.md --id notes/1      # one markdown document
gidx put note.md                   # markdown whose YAML frontmatter has an id
gidx put docs.json                 # one JSON document, or a JSON array of them
cat docs.jsonl | gidx put          # JSONL on standard input
gidx put audio.json --transcriber <id>
gidx put --format firecrawl crawl.json   # a saved tool result, mapped to documents
```

Reads the file, or standard input when no file or `-` is given. The body can be:

- Markdown. `--id` names it, or YAML frontmatter holds document keys (`id`, `uri`, `fields`, `metadata`, `via`, `sourceUri`, `retrievedAt` and the rest). The frontmatter cannot set `markdown`, `bytes` or `file`.
- One JSON document, a JSON array of documents, or JSONL, one document per line.

A JSON document's keys are those of [`PutDocument`](library.md#put-and-remove). Its `file` is read on this machine, relative to the current folder. `--transcriber <id>` allows a paid or off-machine transcriber to run on the documents' audio.

```text
put: 2 written, 0 unchanged
```

`--format firecrawl|workiq` reads the file, or standard input, as a tool result's JSON and maps it to documents, one per page or item ([Agent push](agents.md)). `--id` with `--format` is `invalid_input`. With `--server`, the result is mapped on this machine.

Putting an unchanged document again writes nothing. A changed one is replaced.

When part of a document could not be read, `gidx put` and `gidx job` also print a `N not fully read:` block, one line for each warning.

`--url` has the index fetch the document itself, from a public `https` address, in an [ingest job](library.md#ingest-jobs):

```sh
gidx put --url https://example.com/talk.wav --id talk --media-type audio/wav
```

The command waits for the job and prints it. It also does this when a server queues a large put. `--no-wait` prints the job at once. A server continues it. In a local index, it continues with `gidx job <id> --wait`.

```text
job: 6f0c...
committed: 1 of 1 indexed, 0 failed
```

### gidx job

```sh
gidx job <id>             # how far it is, and an error for each document that failed
gidx job <id> --wait      # wait until it ends
gidx job <id> --pause     # or --resume, or --cancel
```

Works on a local index and with `--server`. With `--wait`, the command exits 1 if a document failed. Cancelling keeps the documents already indexed.

### gidx reindex

```sh
gidx reindex --server <url>            # what it takes, and how far it is
gidx reindex --server <url> --start
```

Builds a server's index for the embedder its `--next-embedder` names, beside the one in use, and switches to it. [Change the embedder](operations.md#change-the-embedder) describes the steps. Without an option it prints the documents, those that are missing, the price and the disk space, and changes nothing. While a build goes on, it prints how far that is. `gidx job <id>` pauses, resumes or cancels the build. `gidx status` shows it too.

| Option     | What it does                                                                            |
| ---------- | --------------------------------------------------------------------------------------- |
| `--start`  | Build the new table, and switch to it once it is whole.                                 |
| `--switch` | Switch with documents still missing. Searches do not find their media until it is sent. |
| `--back`   | Go back to the embedder from before the switch.                                         |
| `--finish` | Drop the table that searches no longer read. There is no way back after it.             |

It works with `--server` only. For a local index, run `gidx index --rebuild` with the new embedder.

### gidx patch

```sh
gidx patch notes/1 --fields '{"sensitivityLabel":"private"}'
gidx patch --where sensitivityLabel=internal --fields '{"sensitivityLabel":"private"}'
```

Sets the declared fields in the JSON object without converting or embedding. For both `patch` and `remove`, give ids or one or more `--where` terms. Use only declared fields. All terms must match. `patch` applies to documents of any origin, including synced documents.

### gidx remove

```sh
gidx remove notes/1 notes/2
gidx remove --where sensitivityLabel=expired
gidx remove --all
```

Removes documents you put. An unknown id is skipped. A filter skips documents from other origins. Giving their ids explicitly fails with `conflict`. `--all` removes every document of the collection, indexed files included. Prints `removed: <n>`. Against a server whose [copy in a bucket](operations.md#a-copy-in-a-bucket) does not have the removal yet, it also prints the job that is done once it has.

### gidx erase

Search no longer finds a removed document, but its text stays in the store [for some minutes](privacy.md#removed-documents). This deletes every copy now. A search running at that moment can fail. A server does it on its own, so the command refuses one.

### gidx find-public

```sh
gidx find-public red lantern --licence by --licence cc0 --limit 5
gidx find-public red lantern --like photo.png --provider commons
gidx find-public rain on a tin roof --media audio --like rain.wav
gidx find-public lantern festival --media video
gidx find-public red lantern --provider unsplash --provider pexels --dry-run
```

Searches public images, sounds and videos live and ranks the hits here. Images are ranked by their thumbnails in the image space. Sounds (`--media audio`, Openverse) are ranked by embedding each hit's preview clip in the audio–text space, which needs `gidx setup`; previews that are not WAV need FFmpeg. Videos (`--media video`, Commons) are ranked by their poster in the image space and by their title and description. Nothing enters the index; [`gidx save-public`](#gidx-save-public) copies a hit in. Thumbnails, previews and vectors are kept for the query only.

| Provider    | Key variable                           | Called          | Rules                                                                                                                            |
| ----------- | -------------------------------------- | --------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `openverse` | none (optional app credentials, below) | by default      | images and audio; thumbnails and previews for one query only; link the landing page, show "made using Openverse", do not hotlink |
| `commons`   | none                                   | by default      | images and video; may be linked from `upload.wikimedia.org` with attribution                                                     |
| `unsplash`  | `UNSPLASH_ACCESS_KEY`                  | only when named | may be hotlinked; saving first calls the photo's `download_location`                                                             |
| `pexels`    | `PEXELS_API_KEY`                       | only when named | may be hotlinked; show a link back to Pexels                                                                                     |
| `pixabay`   | `PIXABAY_API_KEY`                      | only when named | API replies kept in memory for 24 hours, as its terms require; do not hotlink                                                    |

The keyed providers search images only; naming a provider that does not search the `--media` kind is `invalid_input`. Keys come only from the environment. A named provider whose key is not set fails with `credential_missing`, naming the variable.

| Option             | What it does                                                                                                                                                                      |
| ------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--media <kind>`   | `image` (default), `audio` or `video`.                                                                                                                                            |
| `--like <file>`    | An example image, or a sound with `--media audio`. It re-ranks the hits the words found and adds none. It leaves the machine only with `--embed-query` and a hosted `--embedder`. |
| `--provider <id>`  | A provider from the table above. Repeatable. Default: `openverse` and `commons`, the providers that need no key.                                                                  |
| `--licence <code>` | Keep only this licence: `cc0`, `pdm`, `by`, `by-sa`, `by-nc`, `by-nd`, `by-nc-sa`, `by-nc-nd`, the site licences `unsplash`, `pexels` and `pixabay`, or `unknown`. Repeatable.    |
| `--limit <n>`      | The most hits. Default 10.                                                                                                                                                        |
| `--dry-run`        | Check the query and report the calls it would make, without any request or embedding. Needs no model.                                                                             |
| `--embed-query`    | With a hosted `--embedder`, send it the words, the thumbnails and the `--like` image to rank them. Without it a hosted embedder is refused before any request.                    |

Each hit prints its provider, title, licence and version, duration in seconds when reported, landing page, attribution line and, for Openverse, its credit line:

```text
1. [openverse] <title>  by 2.0  12.5s  <landing page>
   <attribution>
   made using Openverse
```

A provider call that failed adds a `note:` line. Openverse is anonymous by default; set `OPENVERSE_CLIENT_ID` and `OPENVERSE_CLIENT_SECRET` to raise its rate limits. `gidx find-public` runs only on this machine, so `--server` is refused.

`--dry-run` still checks that each named provider's key is set. It prints one line per provider, then the total. Each provider is asked for up to 20 candidates, so up to 20 thumbnails, or with `--media audio` up to 20 previews and no thumbnails:

```text
unsplash: 1 search, up to 20 thumbnails
pexels: 1 search, up to 20 thumbnails
planned calls: 42
```

```text
openverse: 1 search, up to 0 thumbnails, up to 20 previews
planned calls: 21
```

With `--json`, the result has `hits`, `calls`, `providers` (each with its `paid` flag and `rules`), `paidCalls`, `planned`, `plannedCalls` and `dryRun`.

### gidx save-public

```sh
gidx find-public red lantern --provider unsplash --json > hits.json
jq '.hits[0]' hits.json > hit.json
gidx save-public hit.json --folder ~/photos
```

Takes one hit as `gidx find-public --json` prints it, from a file or from standard input with `-`. It runs the provider's own save step (Unsplash's `download_location`), downloads the hit to `<folder>/public/<provider>/<id>.<ext>` (an image hit's image, an audio hit's clip, a video hit's poster image), writes the hidden sidecar `.<file>.public.json` beside it with the hit's provider, licence, attribution, landing page and creator, plus `mediaUrl` (the image, clip or video's own URL) and, for a video, `media: video` and the poster filename in `gidxPoster`, then indexes the folder. The sidecar's values become the file's fields, so `--where licence=unsplash` or `--where provider=commons` finds saved hits.

```text
saved public/unsplash/<id>.jpg
licence: unsplash
<attribution>
indexed: 1 written, 0 removed
```

With `--json`, it prints `{ id, path, fields, calls, indexed }`: the saved file, what its sidecar holds, the requests made, and the result of indexing the folder.

A keyed provider whose key is not set is refused with `credential_missing`. `gidx save-public` writes into this machine's folder, so `--server` is refused.

### gidx get

```sh
gidx get <id>                                # one stored document, or null
gidx get <id> --where media=image            # null too when it does not match
gidx get <id> --text                         # with its text, up to 200,000 characters
gidx get <id> --offset 200000                # the text from there, as `nextOffset` says
```

### gidx list

```sh
gidx list --where media=image --limit 50     # the first page
gidx list --limit 50 --offset 50             # the next
```

| Option           | Default | What it does                                                 |
| ---------------- | ------- | ------------------------------------------------------------ |
| `--where <expr>` | none    | List only documents that match. Repeatable: every one holds. |
| `--limit <n>`    | `20`    | How many documents to list. At most 1,000.                   |
| `--offset <n>`   | `0`     | How many to pass over first.                                 |

### gidx keys new

Prints a bearer key, `secret`, and the `entry` for the server's configuration, which holds only its hash. [Access](access.md) explains keys and tokens.

| Option                 | Default   | What it does                                                      |
| ---------------------- | --------- | ----------------------------------------------------------------- |
| `--collections <name>` | every one | A collection it opens. Repeatable.                                |
| `--base-filter <json>` | none      | An array of filter terms that every document it reads must match. |
| `--field-types <json>` | inferred  | The types of the filter's fields, such as `{"team":"string"}`.    |
| `--scope <scope>`      | `read`    | `read`, or `write` for a key that may also change the index.      |
| `--label <text>`       | none      | A name for the entry.                                             |

### gidx signing-keys new

Prints an Ed25519 private key, `secret`, and the public `entry` for the server's configuration.

| Option                           | Default   | What it does                                                 |
| -------------------------------- | --------- | ------------------------------------------------------------ |
| `--max-token-lifetime <seconds>` | required  | The longest a token signed with it may last.                 |
| `--expires-at <seconds>`         | never     | When the key itself ends, in Unix seconds.                   |
| `--collections <name>`           | every one | A collection its tokens may open. Repeatable.                |
| `--base-filter <json>`           | none      | Filter terms that every document its tokens read must match. |
| `--field-types <json>`           | inferred  | The types of the filter's fields.                            |

### gidx metrics-keys new

Prints a credential for a server's [metrics](operations.md#metrics) and its `entry`. `--label <text>` names the entry.

### gidx token

Mints a [signed read token](access.md#signed-tokens) offline.

| Option                   | Default           | What it does                                  |
| ------------------------ | ----------------- | --------------------------------------------- |
| `--private-key <file>`   | required          | The signing key's `secret`, as a PEM file.    |
| `--key-id <id>`          | required          | The `keyId` of the signing key's entry.       |
| `--expires-at <seconds>` | required          | When the token ends, in Unix seconds.         |
| `--collections <name>`   | the signing key's | A collection it opens. Repeatable.            |
| `--filter <json>`        | none              | Filter terms to add to the signing key's own. |
| `--sub <id>`             | none              | An opaque user id, which the server logs.     |
| `--jti <id>`             | none              | An id for the token, which the server logs.   |

### gidx serve

```sh
gidx serve --config server.json --folder ~/photos --port 7700
gidx --server http://127.0.0.1:7700 find red lantern
```

The server prints its address and runs until SIGINT or SIGTERM. It makes the index folder when there is none, and ends with `store_settings_invalid` when it cannot make or write it. The API key selects the only tenant, `default`. The server uses the index in `--index` (default `<folder>/.gidx`), and in it the collection `--collection` names. `index`, `find`, `outliers`, `warm`, `status`, `collections`, `put`, `job`, `reindex`, `patch`, `remove`, `get`, `list` and `mcp` work against it with `--server`. The server embeds.

| Option                                 | Default                        | What it does                                                                                                                                                                                                                                         |
| -------------------------------------- | ------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--config <file>`                      | none                           | The server JSON with [keys](access.md) and [fields](server.md#declare-fields). This or `--config-json` is required.                                                                                                                                  |
| `--config-json <json>`                 | none                           | The same JSON itself, for a host that passes it as a secret in the environment.                                                                                                                                                                      |
| `--body-limit <bytes>`                 | 268435456                      | Largest HTTP request body in bytes, from 1 to 268435456 (256 MiB). Larger bodies return HTTP 413 (`payload_too_large`).                                                                                                                              |
| `--cache-limit <bytes>`                | a quarter of memory            | Bytes for the LanceDB caches, shared by every store in the process. See [Memory](operations.md#memory).                                                                                                                                              |
| `--body-budget <bytes>`                | an eighth of memory            | Bytes of request bodies held at once. Past it, HTTP 429 (`quota_exceeded`).                                                                                                                                                                          |
| `--stop-timeout <ms>`                  | `20000`                        | Milliseconds requests in progress may finish after SIGTERM or SIGINT, from 0 to 600000. See [Stopping](operations.md#stopping).                                                                                                                      |
| `--restarts <n>`                       | none                           | How many times what runs this server started it again after it stopped by itself. `status` answers it as `server.restarts`. The [Cloudflare template](deploy.md#always-on) sets it.                                                                  |
| `--wanted-region <region>`             | none                           | The region this server should run in. When Cloudflare says it runs in another, `status` answers both, as `server.region` and `server.wantedRegion`, and the server logs it once.                                                                     |
| `--next-embedder <name>`               | none                           | The embedder that [`gidx reindex`](#gidx-reindex) builds the index for, beside `--embedder`: `siglip2`, `scripted` or a hosted `<route>/<vendor>/<model>`.                                                                                           |
| `--next-embedder-key-env <name>`       | `GROVEINDEX_NEXT_EMBEDDER_KEY` | The environment variable that holds its key.                                                                                                                                                                                                         |
| `--next-embedder-profile <name>`       | none                           | Its AWS profile, for a `bedrock` one, in place of a key.                                                                                                                                                                                             |
| `--next-embedder-dimension <n>`        | the model's own                | Its vector length.                                                                                                                                                                                                                                   |
| `--next-embedder-region <region>`      | none                           | Its region.                                                                                                                                                                                                                                          |
| `--host [host]`                        | `127.0.0.1`                    | Listen on this address. Bare `--host` binds all interfaces (`0.0.0.0`).                                                                                                                                                                              |
| `--port <n>`                           | `7700`                         | The port. `0` picks a free one.                                                                                                                                                                                                                      |
| `--allow-root <dir>`                   | none                           | A folder `/mcp` may read a `file` from, for `put`. Repeatable. With none, every `file` over HTTP is refused. A path is read only when its real path lies under a root.                                                                               |
| `--blob-source <uri>`                  | none                           | A read-only content-addressed source of media bytes: a folder, `file://`, `https://` or `s3://`.                                                                                                                                                     |
| `--blob-endpoint <url>`                | none                           | An `s3://` source's endpoint, for an S3-compatible store such as R2.                                                                                                                                                                                 |
| `--blob-region <name>`                 | none                           | An `s3://` source's region.                                                                                                                                                                                                                          |
| `--blob-credential <field=VARIABLE>`   | none                           | An `s3://` credential field (`accessKeyId`, `secretAccessKey`, `sessionToken`), read from the named environment variable. Repeatable.                                                                                                                |
| `--copy <url>`                         | none                           | Keep a [copy of the index folder in a bucket](operations.md#a-copy-in-a-bucket): an `s3://bucket/prefix` URL.                                                                                                                                        |
| `--copy-endpoint <url>`                | none                           | The copy's endpoint, for an S3-compatible store such as R2.                                                                                                                                                                                          |
| `--copy-region <region>`               | none                           | The copy's region.                                                                                                                                                                                                                                   |
| `--copy-credential <field=VARIABLE>`   | the AWS variables              | A credential field of the copy (`accessKeyId`, `secretAccessKey`, `sessionToken`), read from the named environment variable. Repeatable.                                                                                                             |
| `--follow`                             | off                            | Follow the copy and only read: download it into the empty folder `--index` names, keep up with it, and answer searches from it. Needs `--copy`.                                                                                                      |
| `--saved-in-copy`                      | off                            | For a [disk that does not outlive the server](operations.md#a-disk-that-does-not-outlive-the-server): answer a save once the copy has it, show it in searches only then, and start by taking the copy over. Needs `--copy`.                          |
| `--take-over`                          | off                            | Run [two servers of one index](operations.md#two-servers-one-that-takes-over), each with this flag: one writes, the other answers searches and takes over by itself when the first is lost. Needs `--copy`, and answers a save once the copy has it. |
| `--own-url <url>`                      | none                           | With `--take-over`: where the other server reaches this one, to pass on what only the writer answers.                                                                                                                                                |
| `--peer <url>`                         | none                           | With `--take-over`: the `--own-url` of the other server. What only the writer answers is passed on there, with the caller's credential, and to no other address. Repeatable.                                                                         |
| `--backup <url>`                       | none                           | Keep [snapshots of the index](operations.md#snapshots) in another place in a bucket: an `s3://bucket/prefix` URL. Needs `--copy`.                                                                                                                    |
| `--backup-endpoint <url>`              | the copy's                     | That place's endpoint.                                                                                                                                                                                                                               |
| `--backup-region <region>`             | the copy's                     | That place's region.                                                                                                                                                                                                                                 |
| `--backup-credential <field=VARIABLE>` | the copy's                     | A credential field of that place, as `--copy-credential`. Repeatable.                                                                                                                                                                                |
| `--backup-every <time>`                | only when asked                | Take a snapshot this often, such as `24h`.                                                                                                                                                                                                           |
| `--backup-keep <time>`                 | `30d`                          | How long to keep each snapshot, in `m`, `h` or `d`.                                                                                                                                                                                                  |

For a [copy in a bucket](operations.md#a-copy-in-a-bucket), set `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY`, plus `AWS_SESSION_TOKEN` for temporary credentials. Use `--copy-credential` to supply a different mapping. A bucket used as a blob source has its own explicit `--blob-credential` mapping and [SDK requirements](server.md#read-media-by-hash).

```sh
gidx serve --config server.json --index ~/indexes/photos
gidx serve --config server.json --index /data/indexes/photos --copy s3://bucket/indexes/photos --copy-endpoint https://s3.example.com --copy-region auto --host --body-limit 8388608
```

Create `server.json` and set the client key as in [Access](access.md). `--blob-endpoint`, `--blob-region` and `--blob-credential` without `--blob-source` are `invalid_input`. [HTTP server](server.md) covers the blob source and the API.

There is no TLS. Put the server behind your own TLS terminator before it leaves the machine.

### gidx adopt

```sh
gidx adopt --index /data --copy s3://bucket/index --copy-endpoint https://s3.example.com
```

After a lost disk, makes the empty folder `--index` names the writer of the index's [copy in a bucket](operations.md#a-copy-in-a-bucket), and downloads the copy into it. Start the server on the folder afterwards. A server that still ran on the old folder stops taking saves. A folder that holds an index is refused, and nothing in it is changed. If the command ends early, run it again on the same folder. Takes `--copy`, `--copy-endpoint`, `--copy-region` and `--copy-credential`, as [`gidx serve`](#gidx-serve) does.

### gidx snapshot

```sh
gidx snapshot --server https://index.example.com
gidx snapshot --server https://index.example.com --keep 90d
```

Has the server keep the present state of its index as a [snapshot](operations.md#snapshots), and waits until it is whole. Everything the server answered before the command is in it. `--keep` sets how long it is kept, in `m`, `h` or `d`; the default is the server's `--backup-keep`. Needs a server started with `--backup`, and a write key that is limited to no collection.

### gidx snapshots

```sh
gidx snapshots --server https://index.example.com
gidx snapshots --server https://index.example.com --delete 2026-01-05T09-30-00-1a2b3c
```

Lists the snapshots, the newest first: the id, when it was taken, how long it is kept and its size. `--delete` deletes one before its time.

### gidx restore

```sh
gidx restore latest --server https://index.example.com
gidx restore 2026-01-05T09-30-00-1a2b3c --server https://index.example.com --bring-back
gidx restore latest --backup s3://other-bucket/snapshots --copy s3://new-bucket/index --bring-back
```

With `--server`, sets the server's index back to a [snapshot](operations.md#restore-a-snapshot), by its id or `latest`, and waits until the server has started again with it. Prints the saves since then that are not in it. What was removed since stays removed; `--bring-back` brings it back. Needs what `gidx snapshot` needs, and a server that is started again when it ends.

Without `--server`, makes the empty place `--copy` names the copy of a new index with the state of the snapshot. Everything in the snapshot comes back, so it needs `--bring-back`. Takes `--copy`, `--copy-endpoint`, `--copy-region`, `--copy-credential`, `--backup`, `--backup-endpoint`, `--backup-region` and `--backup-credential`, as [`gidx serve`](#gidx-serve) does.

### gidx mcp

```sh
gidx mcp --folder ~/photos
gidx mcp --folder ~/photos --public
```

Runs the MCP server over stdio. `--public` adds the `find_public` and `save_public` tools. `--allow-retention` sets `"provider-terms"` for the hosted models the server's tools use; the `status` tool carries the same `retention` record as `gidx status --json`. It uses the browser that `gidx setup` chose. See [MCP server](mcp.md).

## Environment variables

| Variable                                                                                                                            | Read by                                      | What it holds                                                                            |
| ----------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------- | ---------------------------------------------------------------------------------------- |
| `GROVEINDEX_API_KEY`                                                                                                                | `--server`                                   | The server's API key (rename with `--server-key-env`)                                    |
| `GROVEINDEX_<FLAG>`                                                                                                                 | `serve`                                      | Any flag of `serve`, such as `GROVEINDEX_COPY_ENDPOINT` ([settings](deploy.md#settings)) |
| `GROVEINDEX_EMBEDDER_KEY`, `GROVEINDEX_NEXT_EMBEDDER_KEY`, `GROVEINDEX_SPACE_KEY`, `GROVEINDEX_TEXT_KEY`, `GROVEINDEX_RERANKER_KEY` | `serve`                                      | The key of each hosted service, when no `--…-key-env` names a variable                   |
| `GROVEINDEX_MODELS`                                                                                                                 | every command                                | The model folder, when `--models` is not given                                           |
| `GROVEINDEX_DEVICE`                                                                                                                 | local inference                              | Device mode when `--device` is absent (`auto` or `cpu`)                                  |
| `GROVEINDEX_STATE`                                                                                                                  | every command                                | The state directory, when `--state` is not given                                         |
| `GROVEINDEX_FFMPEG`                                                                                                                 | commands that decode audio                   | The FFmpeg binary, when `--ffmpeg` is not given                                          |
| `OPENVERSE_CLIENT_ID`, `OPENVERSE_CLIENT_SECRET`                                                                                    | `find-public`, `mcp --public`                | Openverse app credentials, for higher rate limits                                        |
| `UNSPLASH_ACCESS_KEY`, `PEXELS_API_KEY`, `PIXABAY_API_KEY`                                                                          | `find-public`, `save-public`, `mcp --public` | The key of each keyed provider, read only when it is named                               |
| `GROVEINDEX_OPENVERSE_URL`, `GROVEINDEX_COMMONS_URL`, `GROVEINDEX_UNSPLASH_URL`, `GROVEINDEX_PEXELS_URL`, `GROVEINDEX_PIXABAY_URL`  | `find-public`, `save-public`, `mcp --public` | Other endpoints for the providers, such as a test server                                 |
| `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `AWS_SESSION_TOKEN`                                                                   | `serve`, `adopt`                             | Default credentials of the copy                                                          |
| the names given to `--copy-credential`                                                                                              | `serve`, `adopt`                             | Explicit credentials of the copy                                                         |
| the names given to `--backup-credential`                                                                                            | `serve`                                      | Explicit credentials of the snapshots' place                                             |
| the names given to `--blob-credential`                                                                                              | `serve`                                      | `s3://` blob source credentials                                                          |

## Output and errors

Without `--json`, output is the short text shown above. With `--json`, each command prints its result as one line of JSON, with the shapes in the [library reference](library.md).

A failure exits 1 and prints the code, message and hint:

```text
error invalid_input: Give words, --like or --like-id to find by.
```

With `--json`, the error goes to stderr as JSON:

```json
{
  "error": {
    "code": "invalid_input",
    "message": "Unknown filter field \"bogus\".",
    "hint": "Allowed fields: title, description, language, statusCode, etag, contentType, sensitivityLabel, folder, name, ext, size, media, provider, licence, licenceVersion, licenceUrl, attribution, landing, creator, mediaUrl, feed, published, duration, enclosureType, host, finalUrl, capturedAt, id, uri, path, view.",
    "details": { "filter": "bogus=1" }
  }
}
```

[Errors](errors.md) lists every code.
