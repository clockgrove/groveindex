# Command line

`gidx` indexes and searches a plain folder, and serves it over HTTP or MCP. The [README](../README.md#install) shows how to install it.

## Global options

Every command takes these. Put them before or after the command name.

| Option                      | Default                                      | What it does                                                                                                           |
| --------------------------- | -------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `--folder <dir>`            | the current folder                           | The folder to index. The local index goes in it.                                                                       |
| `--index <dir>`             | `<folder>/.gidx`                             | Where the local index is kept.                                                                                         |
| `--collection <name>`       | `default`                                    | The collection to use.                                                                                                 |
| `--remote <url>`            | none                                         | Use a GroveIndex server instead of the local index.                                                                    |
| `--key-env <name>`          | `GROVEINDEX_API_KEY`                         | The environment variable that holds the server's API key.                                                              |
| `--models <dir>`            | see below                                    | Where the models are kept.                                                                                             |
| `--embedder <name>`         | `siglip2`                                    | `siglip2`, `scripted` for an offline deterministic embedder (tests and demos), or a hosted `<route>/<vendor>/<model>`. |
| `--embedder-key-env <name>` | none                                         | The environment variable that holds the hosted embedder's key. Required with a hosted embedder.                        |
| `--dimension <n>`           | the model's                                  | The hosted embedder's vector dimension.                                                                                |
| `--region <region>`         | none                                         | The hosted embedder's region (`bedrock`).                                                                              |
| `--ffmpeg <path>`           | `GROVEINDEX_FFMPEG`, then `ffmpeg` on `PATH` | The FFmpeg binary for audio other than WAV.                                                                            |
| `--state <dir>`             | `GIDX_STATE`, then see below                 | GroveIndex's state folder: web captures and the browser choice.                                                        |
| `--json`                    | off                                          | Print JSON. Errors go to stderr as JSON.                                                                               |
| `-V`, `--version`           |                                              | Print the version.                                                                                                     |
| `-h`, `--help`              |                                              | Print help, for `gidx` or one command.                                                                                 |

The models folder is the first of: `--models`, `$GIDX_MODELS`, `$XDG_CACHE_HOME/groveindex/models`, `%LOCALAPPDATA%\groveindex\models` on Windows, and `~/.cache/groveindex/models`.

The state folder is the first of: `--state`, `$GIDX_STATE`, `$XDG_STATE_HOME/groveindex`, `%LOCALAPPDATA%\groveindex\state` on Windows, and `~/.local/state/groveindex`.

With the default `siglip2`, every command that opens the local index also adds the CLAP audio space and the Whisper transcriber, each once all of its files are in the models folder (`gidx setup audio`). `--embedder scripted` adds a scripted audio space and transcriber instead, so audio commands can be tried offline.

## Commands

| Command                  | What it does                                                        |
| ------------------------ | ------------------------------------------------------------------- |
| `gidx setup [target]`    | Download a pinned model and check every file's hash                 |
| `gidx index [folder]`    | Bring the index up to date with the folder                          |
| `gidx find [words...]`   | Find documents by words, example files, indexed documents, or a mix |
| `gidx rank <ids...>`     | Order documents by distance from the rest, most distant first       |
| `gidx status`            | Show the index's state                                              |
| `gidx put [file]`        | Index documents you hand over, by id                                |
| `gidx remove <ids...>`   | Remove documents you put                                            |
| `gidx public <words...>` | Search public images, sounds and videos, ranked on this machine     |
| `gidx save <hit>`        | Copy one public hit into the folder, then index it                  |
| `gidx serve`             | Serve the folder's index over HTTP, with MCP at `/mcp`              |
| `gidx mcp`               | Run the MCP server over stdio                                       |

### gidx setup

```sh
gidx setup          # the image model; the same as `gidx setup image`
gidx setup audio    # the audio models
```

| Target            | Model                                           | Size              |
| ----------------- | ----------------------------------------------- | ----------------- |
| `image` (default) | SigLIP2 base, which embeds images and text      | 689,657,771 bytes |
| `audio`           | CLAP htsat-unfused, which embeds audio and text | 246,243,365 bytes |
|                   | Whisper base, which transcribes speech          | 138,930,955 bytes |

Each model is pinned to a Hugging Face revision, with a sha256 and size per file. Setup downloads from Hugging Face. When that host fails, it uses the mirror on this repository's GitHub releases. A file already present with the right hash is skipped. Prints the model folder, one per line for `audio`. Any other target is `invalid_input`.

```sh
gidx setup web                                  # the Chromium headless shell
gidx setup web --channel chrome                 # an installed Chrome
gidx setup web --connect ws://host:3000/        # a Playwright browser server
gidx setup web --cdp http://host:9222           # Chrome DevTools Protocol
```

`gidx setup web` chooses the browser that [web indexing](#index-web-pages) captures with. With no option it installs the Chromium headless shell through playwright-core's installer; GroveIndex depends on `playwright-core`, so installing GroveIndex downloads no browser. `--channel chrome` uses an installed Chrome. `--connect <ws-endpoint>` uses a Playwright browser server and `--cdp <url>` a Chrome DevTools Protocol endpoint; both are remote browsers. Nothing is installed for `--channel`, `--connect` or `--cdp`. The choice is recorded in `<state>/web/browser.json`, and `gidx index` and `gidx mcp` use it. An unreachable browser is `browser_missing`.

Once installed, the audio models are used by every command that opens the local index. An index built before they were installed needs `gidx index --rebuild`. Whisper transcribes speech as English.

### gidx index

```sh
gidx index ~/photos
gidx index ~/photos --rebuild    # embed everything again
```

The folder argument does the same as `--folder`. Each non-hidden file in the folder and its subfolders is a document:

- Its id is its path relative to the folder, `/`-separated, such as `lamps/lantern.png`.
- Its fields are `folder` (the subfolder, `""` at the top), `name`, `ext` (lower case, no dot), `size` (bytes) and `media` (`image` or `audio`). There is nothing to configure.
- A file [`gidx save`](#gidx-save) wrote also has the fields `provider`, `licence`, `licenceVersion`, `licenceUrl`, `attribution`, `landing`, `creator` and `mediaUrl`, read from the hidden sidecar `.<file>.public.json` beside it, and a saved video's poster has `media` `video`. Each is present only when the hit reported it.
- Its text is its string fields, so words in a path match.
- Its version is its size and modification time, and its sidecar's when it has one.

A file with an audio extension (`wav`, `mp3`, `flac`, `ogg`, `oga`, `opus`, `m4a`, `aac`, `wma`, `aif`, `aiff`, `webm`, `mka`, `caf`) is audio. It is cut into 10-second mono windows at 48 kHz, one `audio` view each, anchored by start and end. With the audio models installed, CLAP embeds each window and Whisper turns its speech into `transcript` views; without them, an audio file is found only by its text and fields. WAV decodes in GroveIndex's own code. Every other format decodes through FFmpeg, run as a child process with fixed arguments. Without FFmpeg, such a file is indexed by its text and fields, and is decoded at the next `gidx index` once FFmpeg is found.

Every other file is read as an image, so keep only images and audio in the folder.

Output:

```text
indexed: 3 written, 0 removed, 3 images, 0 audio windows and 6 texts embedded, 0 s transcribed
```

`gidx find` does not re-index. Run `gidx index` after the folder changes.

#### Index web pages

```sh
gidx index --urls pages.txt
gidx index --sitemap https://example.com/sitemap.xml
```

`--urls <file>` reads one http(s) URL per line; blank lines and lines starting with `#` are skipped. `--sitemap <url>` reads a urlset, or a sitemap index one level deep. Either indexes those pages instead of the folder. No link is followed.

| Option            | What it does                                                                                                               |
| ----------------- | -------------------------------------------------------------------------------------------------------------------------- |
| `--ignore-robots` | Index pages that robots.txt disallows. By default robots.txt is honoured, for the user-agent token `GroveIndex`, else `*`. |
| `--rebuild`       | Also capture every page again.                                                                                             |

Each page is one document:

- Its id and `uri` are the URL.
- Its text is the page's main content as markdown, in `text` views anchored by section (`m0`, `m1`, ...).
- Its image views are `viewport` (the first screen) and `tile1` to `tileN` (the full page cut into viewport-height tiles, at most 20), at a viewport of 1280×800, in the image space. A hit's `view` names the tile, and `gidx find` prints it as `image tile2`.
- Its fields are `title`, `host`, `finalUrl` and `capturedAt`.

The pages have origin `web`. Indexing another list replaces the web pages of the index, as indexing a folder replaces its files; documents put by agents are untouched. With `--remote`, pages are captured on this machine and sent to the remote index.

A page with a stored `ETag` or `Last-Modified` gets a conditional request, and a `304` skips its capture. Otherwise the sitemap `lastmod`, else a hash of the page's visible text, decides. The browser starts only when some page needs capture. `--embedder scripted` also captures with a scripted capture, with no browser, so offline runs need nothing installed.

Captures are kept in `<state>/web/pages/<sha256 of the URL>/`: `page.md`, `page.json`, `viewport.png` and `tileN.png`. Screenshots go nowhere else, except to a hosted embedder you pass and, with `--remote`, to your server like any media.

A page that is not indexed is printed as `skipped: <url> (<reason>)`, with reason `robots.txt` or `HTTP <status>`:

```text
skipped: https://example.com/private (robots.txt)
```

With `--json`, the result is the sync result plus `skipped: [{ url, reason }]`.

### gidx find

```sh
gidx find red lantern                              # by words
gidx find --like photo.png                         # by an example file
gidx find --like-id lamps/lantern.png --limit 2    # by an indexed document
gidx find lamp --where folder=lamps --where 'size<16000'
```

| Option           | What it does                                                            |
| ---------------- | ----------------------------------------------------------------------- |
| `--like <file>`  | An example image or audio file. Repeatable.                             |
| `--like-id <id>` | An indexed document as an example. Repeatable.                          |
| `--where <expr>` | A field filter. Repeatable; all must hold.                              |
| `--limit <n>`    | The most hits to return. Default 20.                                    |
| `--embed-query`  | Embed the query with a hosted embedder, which sends it to that service. |

Give words, `--like`, `--like-id`, or a mix. An audio example is decoded as the folder's audio is. `--like-id` needs a document with an image or audio view: a text-only document, such as a pushed markdown note, is `invalid_input`.

A `--where` expression is `<field><op><value>`, with `op` one of `=`, `!=`, `<`, `>`, `<=`, `>=`. Quote it in the shell when it holds `<` or `>`. The field is a declared field or `id`, `uri`, `path` or `view`. On a `strings` field only `=` works, and means the list holds the value. `<=` and `>=` work only on number fields. On a folder index the fields are `folder`, `name`, `ext`, `size` and `media`, plus the public-hit fields `provider`, `licence`, `licenceVersion`, `licenceUrl`, `attribution`, `landing`, `creator` and `mediaUrl`.

Output, one line per hit: rank, id and fused score.

```text
1. lamps/lantern.png  0.0656
2. bridge.png  0.0484
```

A hit whose best view is anchored also shows that view's kind and moment, such as `transcript 0:10.0–0:15.0` for an audio file in an index with a transcriber.

`note: the index is stale; run gidx index.` follows the hits when the result is not fresh.

### gidx rank

```sh
gidx rank a.png b.png c.png
```

Orders the given documents by the distance of each from the rest, most distant first. Use it to find the odd one out in a set. Prints `id  distance` per line.

Only documents with an image or audio view count. An id that is not indexed, or a text-only document, is skipped. With fewer than three such documents the ranking is empty, and the command prints a blank line.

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
```

When the index takes audio (the CLAP model is installed, or `--embedder scripted`), it also lists the audio decoders on this machine, also under `--remote`: `decoder wav: built in`, and `decoder ffmpeg:` with its path or `missing`.

### gidx put

```sh
gidx put note.md --id notes/1      # one markdown document
gidx put note.md                   # markdown whose YAML frontmatter has an id
gidx put docs.json                 # one JSON document, or a JSON array of them
cat docs.jsonl | gidx put          # JSONL on standard input
gidx put audio.json --transcriber <id>
```

Reads the file, or standard input when no file or `-` is given. The body can be:

- Markdown. `--id` names it, or YAML frontmatter holds document keys (`id`, `uri`, `fields`, `metadata`, `via`, `sourceUri`, `retrievedAt` and the rest). The frontmatter cannot set `markdown`, `bytes` or `file`.
- One JSON document, a JSON array of documents, or JSONL, one document per line.

A JSON document's keys are those of [`PutDocument`](library.md#put-and-remove). Its `file` is read on this machine, relative to the current folder. `--transcriber <id>` allows a paid or off-machine transcriber to run on the documents' audio.

```text
put: 2 written, 0 unchanged
```

Putting an unchanged document again writes nothing. A changed one is replaced.

### gidx remove

```sh
gidx remove notes/1 notes/2
```

Removes documents you put. An unknown id is skipped. A document indexed from the folder or another source is refused with `invalid_input`. Prints `removed: <n>`.

### gidx public

```sh
gidx public red lantern --licence by --licence cc0 --limit 5
gidx public red lantern --like photo.png --provider commons
gidx public rain on a tin roof --media audio --like rain.wav
gidx public lantern festival --media video
gidx public red lantern --provider unsplash --provider brave --dry-run
```

Searches public images, sounds and videos live and ranks the hits here. Images are ranked by their thumbnails in the image space. Sounds (`--media audio`, Openverse) are ranked by embedding each hit's preview clip in the audio–text space, which needs `gidx setup audio`; previews that are not WAV need FFmpeg. Videos (`--media video`, Commons) are ranked by their poster in the image space and by their title and description. Nothing enters the index; [`gidx save`](#gidx-save) copies a hit in. Thumbnails, previews and vectors are kept for the query only.

| Provider    | Key variable                           | Called                | Rules                                                                                                                            |
| ----------- | -------------------------------------- | --------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `openverse` | none (optional app credentials, below) | by default            | images and audio; thumbnails and previews for one query only; link the landing page, show "made using Openverse", do not hotlink |
| `commons`   | none                                   | by default            | images and video; may be linked from `upload.wikimedia.org` with attribution                                                     |
| `unsplash`  | `UNSPLASH_ACCESS_KEY`                  | only when named       | may be hotlinked; saving first calls the photo's `download_location`                                                             |
| `pexels`    | `PEXELS_API_KEY`                       | only when named       | may be hotlinked; show a link back to Pexels                                                                                     |
| `pixabay`   | `PIXABAY_API_KEY`                      | only when named       | API replies kept in memory for 24 hours, as its terms require; do not hotlink                                                    |
| `brave`     | `BRAVE_SEARCH_API_KEY`                 | only when named; paid | licence `unknown`; keeps nothing beyond the query, so a hit cannot be saved                                                      |
| `serpapi`   | `SERPAPI_API_KEY`                      | only when named; paid | licence `unknown`                                                                                                                |

The keyed providers search images only; naming a provider that does not search the `--media` kind is `invalid_input`. Keys come only from the environment. A named provider whose key is not set fails with `credential_missing`, naming the variable. Each call to a paid provider is billed by that provider.

| Option             | What it does                                                                                                                                                                   |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `--media <kind>`   | `image` (default), `audio` or `video`.                                                                                                                                         |
| `--like <file>`    | An example image, or a sound with `--media audio`. It re-ranks the hits the words found and adds none. It never leaves the machine.                                            |
| `--provider <id>`  | A provider from the table above. Repeatable. Default: `openverse` and `commons`, the providers that are neither keyed nor paid.                                                |
| `--licence <code>` | Keep only this licence: `cc0`, `pdm`, `by`, `by-sa`, `by-nc`, `by-nd`, `by-nc-sa`, `by-nc-nd`, the site licences `unsplash`, `pexels` and `pixabay`, or `unknown`. Repeatable. |
| `--limit <n>`      | The most hits. Default 10.                                                                                                                                                     |
| `--dry-run`        | Check the query and report the calls it would make, without any request or embedding. Needs no model.                                                                          |
| `--embed-query`    | With a hosted `--embedder`, send it the words, the thumbnails and the `--like` image to rank them. Without it a hosted embedder is refused before any request.                 |

Each hit prints its provider, title, licence and version, duration in seconds when reported, landing page, attribution line and, for Openverse, its credit line:

```text
1. [openverse] <title>  by 2.0  12.5s  <landing page>
   <attribution>
   made using Openverse
```

A provider call that failed adds a `note:` line. When any call went to a paid provider, a last line prints `paid calls: <n>`. Openverse is anonymous by default; set `OPENVERSE_CLIENT_ID` and `OPENVERSE_CLIENT_SECRET` to raise its rate limits. `gidx public` runs only on this machine, so `--remote` is refused.

`--dry-run` still checks that each named provider's key is set. It prints one line per provider, then the total. Each provider is asked for up to 20 candidates, so up to 20 thumbnails, or with `--media audio` up to 20 previews and no thumbnails:

```text
unsplash: 1 search, up to 20 thumbnails
brave (paid): 1 search, up to 20 thumbnails
planned calls: 42
```

```text
openverse: 1 search, up to 0 thumbnails, up to 20 previews
planned calls: 21
```

With `--json`, the result has `hits`, `calls`, `providers` (each with its `paid` flag and `rules`), `paidCalls`, `planned`, `plannedCalls` and `dryRun`.

### gidx save

```sh
gidx public red lantern --provider unsplash --json > hits.json
jq '.hits[0]' hits.json > hit.json
gidx save hit.json --folder ~/photos
```

Takes one hit as `gidx public --json` prints it, from a file or from standard input with `-`. It runs the provider's own save step (Unsplash's `download_location`), downloads the hit to `<folder>/public/<provider>/<id>.<ext>` (an image hit's image, an audio hit's clip, a video hit's poster image, which the folder indexes as a still), writes the hidden sidecar `.<file>.public.json` beside it with the hit's provider, licence, attribution, landing page and creator, plus `mediaUrl` (the image, clip or video's own URL) and, for a video, `media: video`, then indexes the folder. The sidecar's values become the file's fields, so `--where licence=unsplash` or `--where provider=commons` finds saved hits.

```text
saved public/unsplash/<id>.jpg
licence: unsplash
<attribution>
indexed: 1 written, 0 removed
```

A provider whose rules keep nothing beyond the query (`brave`) is refused with `invalid_input`, as is a keyed provider whose key is not set (`credential_missing`). `gidx save` writes into this machine's folder, so `--remote` is refused.

### gidx serve

```sh
GROVEINDEX_API_KEY=change-me gidx serve --folder ~/photos --port 7700
GROVEINDEX_API_KEY=change-me gidx --remote http://127.0.0.1:7700 find red lantern
```

Serves the folder's local index until SIGINT or SIGTERM, and prints `GroveIndex server at http://127.0.0.1:7700`. `index`, `find`, `rank`, `status`, `put`, `remove` and `mcp` work against it with `--remote`. The server embeds.

| Option                               | Default     | What it does                                                                                                                          |
| ------------------------------------ | ----------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `--host <host>`                      | `127.0.0.1` | The address to listen on.                                                                                                             |
| `--port <n>`                         | `7700`      | The port. `0` picks a free one.                                                                                                       |
| `--blob-source <uri>`                | none        | A read-only content-addressed source of media bytes: a folder, `file://`, `https://` or `s3://`.                                      |
| `--blob-endpoint <url>`              | none        | An `s3://` source's endpoint, for an S3-compatible store such as R2.                                                                  |
| `--blob-region <name>`               | none        | An `s3://` source's region.                                                                                                           |
| `--blob-credential <field=VARIABLE>` | none        | An `s3://` credential field (`accessKeyId`, `secretAccessKey`, `sessionToken`), read from the named environment variable. Repeatable. |

The server needs its key in the variable `--key-env` names. `--blob-endpoint`, `--blob-region` and `--blob-credential` without `--blob-source` are `invalid_input`. [HTTP server](server.md) covers the blob source and the API.

There is no TLS. Put the server behind your own TLS terminator before it leaves the machine.

### gidx mcp

```sh
gidx mcp --folder ~/photos
gidx mcp --folder ~/photos --public
```

Runs the MCP server over stdio. `--public` adds the `find_public` and `save_public` tools. It uses the browser that `gidx setup web` chose. See [MCP server](mcp.md).

## Environment variables

| Variable                                                                                                                                   | Read by                          | What it holds                                              |
| ------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------- | ---------------------------------------------------------- |
| `GROVEINDEX_API_KEY`                                                                                                                       | `serve`, `--remote`              | The server's API key (rename with `--key-env`)             |
| `GIDX_STATE`                                                                                                                               | every command                    | The state folder, when `--state` is not given              |
| `GIDX_MODELS`                                                                                                                              | every command                    | The model folder, when `--models` is not given             |
| `GROVEINDEX_FFMPEG`                                                                                                                        | commands that decode audio       | The FFmpeg binary, when `--ffmpeg` is not given            |
| `OPENVERSE_CLIENT_ID`, `OPENVERSE_CLIENT_SECRET`                                                                                           | `public`, `mcp --public`         | Openverse app credentials, for higher rate limits          |
| `UNSPLASH_ACCESS_KEY`, `PEXELS_API_KEY`, `PIXABAY_API_KEY`, `BRAVE_SEARCH_API_KEY`, `SERPAPI_API_KEY`                                      | `public`, `save`, `mcp --public` | The key of each keyed provider, read only when it is named |
| `GIDX_OPENVERSE_URL`, `GIDX_COMMONS_URL`, `GIDX_UNSPLASH_URL`, `GIDX_PEXELS_URL`, `GIDX_PIXABAY_URL`, `GIDX_BRAVE_URL`, `GIDX_SERPAPI_URL` | `public`, `save`, `mcp --public` | Other endpoints for the providers, such as a test server   |
| the names given to `--blob-credential`                                                                                                     | `serve`                          | `s3://` blob source credentials                            |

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
    "message": "Unknown filter field \"bogus\". Allowed fields: folder, name, ext, size, media, provider, licence, licenceVersion, licenceUrl, attribution, landing, creator, id, uri, path, view.",
    "details": { "filter": "bogus=1" }
  }
}
```

[Errors](errors.md) lists every code.
