# Agent push

An agent can hand GroveIndex the result of a tool call as it came back, and search it by words afterwards. Two formats are mapped to documents: `firecrawl`, a web scrape or crawl result, and `workiq`, a retrieve of documents or a blob fetch. Give the name as `format`. The mapping is in [`fromFormat`](library.md#mapped-formats); each document is then put as any other, by id.

The index must declare the mapped fields. The CLI and MCP index does: they are part of `FOLDER_FIELDS`. A library index declares `FORMAT_FIELDS` itself.

## A web scrape and a crawl

Pass the tool result as `result`, the JSON as it was returned. One page is one document; a crawl is one document per page.

```json
{
  "name": "put",
  "arguments": {
    "format": "firecrawl",
    "result": {
      "success": true,
      "data": {
        "markdown": "# Harbour at dawn\n\nThe boats leave at five.",
        "metadata": {
          "title": "Harbour at dawn",
          "language": "en",
          "statusCode": 200,
          "sourceURL": "https://example.com/harbour"
        },
        "screenshot": "https://cdn.example.com/shots/harbour.png"
      }
    }
  }
}
```

```json
{
  "writtenIds": ["https://example.com/harbour"],
  "unchangedIds": [],
  "embeddedImages": 1,
  "embeddedTexts": 2,
  "embeddedAudio": 0,
  "transcribedS": 0
}
```

A put also answers `unread`, a list of `{ id, code, message }`, when part of a document could not be read; it is absent otherwise.

A crawl result, `{ "status": "completed", "data": [page, page] }`, goes in the same way. A page, an array of pages, or the MCP tool result itself (its `structuredContent`, else its JSON text content) is accepted too.

Then search by words:

```json
{ "name": "find", "arguments": { "words": "when do the boats leave", "limit": 3 } }
```

A hit names the page by its URL, and carries its fields and where it came from:

```json
{
  "rank": 1,
  "view": "m0",
  "media": "text",
  "shared": {
    "id": "https://example.com/harbour",
    "uri": "https://example.com/harbour",
    "text": "# Harbour at dawn\n\nThe boats leave at five.",
    "fields": { "title": "Harbour at dawn", "language": "en", "statusCode": 200 },
    "provenance": {
      "origin": "push",
      "via": "firecrawl",
      "sourceUri": "https://example.com/harbour"
    },
    "anchor": { "section": ["Harbour at dawn"] }
  }
}
```

A page's `screenshot` is an image view named `screenshot`, so a search by words or by example can match the page's look as well as its text.

Filter with `where`, such as `"language=en"` or `"statusCode=200"`; the [expression syntax](cli.md#gidx-find) is the CLI's.

### How a page is mapped

| Source                                                                  | Document                                                                             |
| ----------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| `metadata.canonicalUrl`, else `metadata.url`, else `sourceURL`          | `id` and `uri`; also `sourceUri` (see below for pages that share one)                |
| `markdown`                                                              | the text                                                                             |
| `metadata.title`, `description`, `language`, `etag`, `contentType`      | fields of the same name (an array gives its first string)                            |
| `metadata.statusCode`                                                   | field `statusCode`, a number                                                         |
| `screenshot`                                                            | an image view named `screenshot`                                                     |
| all of `metadata`, and every other key of the page (`links`, `html`, …) | `metadata`. A page key that collides with a metadata key goes under `metadata.page`. |
| the format                                                              | `via: "firecrawl"`                                                                   |

Pages of one result that share a `canonicalUrl` (a paginated page, a query-string variant) each stay their own document: a page whose address an earlier page already took uses its next one (`url`, then `sourceURL`), and when all three are taken, its id is that address with `#page-2`, `#page-3` and so on.

A screenshot that is a `data:` URL or base64 is used as it is. An `https` URL is downloaded, only when its host resolves to public addresses alone; the download is pinned to the checked address, follows no redirects, and stops 30 seconds after it starts, however slowly bytes arrive, or at the body limit. An `http` URL, or an address that is not globally reachable (private, loopback, link-local, shared, benchmarking and documentation ranges, and the NAT64, 6to4 and Teredo prefixes that carry an IPv4 address) is `invalid_input`, a failed download is `download_failed`, and a body over the limit is `payload_too_large`.

## A retrieve and a blob fetch

For `workiq`, pass the tool result of a retrieve or of a blob fetch. A retrieve gives documents, each with text:

```json
{
  "name": "put",
  "arguments": {
    "format": "workiq",
    "result": {
      "structuredContent": {
        "markdown": "One document matches: the Q3 plan [1].",
        "resultCount": 1,
        "retrievalHits": [
          {
            "entityId": "doc-41",
            "title": "Q3 plan",
            "markdown": "# Q3 plan\n\nShip the harbour map.",
            "sourceUrl": "https://files.example.com/q3-plan",
            "sensitivityLabel": { "displayName": "General" },
            "author": "Ada"
          }
        ]
      }
    }
  }
}
```

A blob fetch gives bytes:

```json
{
  "name": "put",
  "arguments": {
    "format": "workiq",
    "result": {
      "base64Content": "iVBORw0KGgo…",
      "contentType": "image/png",
      "blobName": "harbour.png"
    }
  }
}
```

A blob whose type GroveIndex cannot read is `unsupported_media`; the other documents of the call are not put.

Search, keeping documents with one label:

```json
{
  "name": "find",
  "arguments": { "words": "harbour map", "where": ["sensitivityLabel=General"] }
}
```

### How a result is mapped

The result is an MCP tool result (its `structuredContent`, else its JSON text content), that object itself, or an array of them. The tool result's own `_meta` is kept on each of its documents as `metadata._meta`, and its `_meta.sensitivityLabel` is the field `sensitivityLabel` of each document whose item carries no label of its own.

The retrieve tool publishes no machine-readable output schema, so the keys read here (`entityId`, `sourceUrl`, `markdown`, `sensitivityLabel`, and the label under `_meta.sensitivityLabel`) follow Microsoft's documented tool output; a key it does not name is kept in `metadata`, never dropped.

A retrieve is one item, or a list of hits under `retrievalHits`, `results`, `value`, `items` or `documents`. The wrapper's other keys (its own `markdown`, `resultCount`, `stoppedReason` and so on) are kept on each hit's document as `metadata.retrieval`. Each item:

| Source                                                                     | Document                 |
| -------------------------------------------------------------------------- | ------------------------ |
| `markdown`, else `content`, else `text` (the others stay in `metadata`)    | the text                 |
| `entityId`, else `id`, else the source URL                                 | `id`                     |
| `sourceUrl`, `sourceURL`, `webUrl` or `url`                                | `uri`                    |
| `sensitivityLabel`: a string, or an object's `name`, `displayName` or `id` | field `sensitivityLabel` |
| `title`, else `name`                                                       | field `title`            |
| every other key                                                            | `metadata`               |
| the format                                                                 | `via: "workiq"`          |

A blob fetch is `{ base64Content, contentType, blobName }`:

| Source                                         | Document                        |
| ---------------------------------------------- | ------------------------------- |
| `base64Content` with `contentType`             | the bytes, with that media type |
| `entityId`, else `id`, else `blobName`         | `id`                            |
| `contentType`, and `sensitivityLabel`, `title` | fields                          |
| the rest                                       | `metadata`                      |
| the format                                     | `via: "workiq"`                 |

## A large result saved to a file

When a tool result is large, the agent may have it saved to a file rather than in its context. Pass the path as `file` instead of copying the result into the call:

```json
{ "name": "put", "arguments": { "format": "firecrawl", "file": "/work/saved/crawl.json" } }
```

`put` takes exactly one of `result` or `file` with `format`, and neither goes with `document` or `documents`. The file is the tool result JSON.

- Over stdio (`gidx mcp`), the path is any file the server process can read.
- Over Streamable HTTP (`gidx serve`), a `file` is read only when its real path lies under a root given with `gidx serve --allow-root <dir>`, repeatable. Any other path is `invalid_input`, and with no roots every file is. A symlink that leads out of a root is refused. The rule holds for a document's own `file` too.

```sh
gidx serve --config server.json --folder ~/photos --allow-root /work/saved
```

The REST `put` route never reads a file. Use `--server` from the command line to send the bytes instead.

## Before indexing

Before indexing a folder, read `baseline` from MCP `status`. If any piece is missing, run the MCP `setup` tool or `gidx setup`. Setup installs the whole local baseline once, and later runs download nothing.

If every piece is installed but `baseline.ready` is false, check that the server can find and execute FFmpeg. The [sandbox](server.md#ffmpeg-sandbox) supports the static Linux build from setup.

## From the command line

`gidx put --format` reads a file, or standard input, as the tool result JSON:

```sh
gidx put --format firecrawl crawl.json
cat retrieve.json | gidx put --format workiq
gidx --server http://127.0.0.1:7700 put --format firecrawl crawl.json
```

```text
put: 12 written, 0 unchanged
```

`--id` with `--format` is `invalid_input`: the ids come from the result. With `--server`, the result is mapped on the caller's side, and the server receives documents.

## Remove

A document's id is the page URL, or the entity id or blob name. Remove by it:

```json
{ "name": "remove", "arguments": { "ids": ["https://example.com/harbour", "doc-41"] } }
```

```sh
gidx remove https://example.com/harbour doc-41
```

Putting the same result again writes nothing. A page that changed is replaced.
