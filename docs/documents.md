# Documents

Every document `put` into an index is a canonical document, as GroveConvert defines it. The format and its JSON Schema are in the package [`@clockgrove/groveconvert`](https://www.npmjs.com/package/@clockgrove/groveconvert) and its repository [clockgrove/groveconvert](https://github.com/clockgrove/groveconvert); the README's [Canonical document](https://github.com/clockgrove/groveconvert#canonical-document) section describes it. The package exports the schema as `canonicalDocumentSchema` (JSON Schema draft 2020-12) and the types `CanonicalDocument`, `Anchor`, `Segment` and `Asset`. GroveIndex imports both and defines no format of its own.

## Fields

| Field      | Holds                                                                                                               |
| ---------- | ------------------------------------------------------------------------------------------------------------------- |
| `markdown` | The document's full text.                                                                                           |
| `metadata` | Facts about the source, such as `mediaType` and `pageCount`.                                                        |
| `anchors`  | Places in the source, each with an `id`: a page, a section, a time range, a sheet and range, a slide or a fragment. |
| `segments` | Spans of the markdown (offsets) tied to an anchor id.                                                               |
| `assets`   | Images and other files pulled out of the source, each with an id and a `sha256`.                                    |
| `warnings` | What the converter could not carry over.                                                                            |
| `producer` | What made the document: `{ name, version, converter }`.                                                             |

## How a document arrives

- `document`: canonical JSON. It is checked against the schema and its cross-references: segment offsets lie inside the markdown and the anchor ids exist. A failure is `invalid_input` naming the path.
- `markdown`, `bytes` with `mediaType`, or `file`: converted by GroveIndex's own converters.

| Media type                                        | Converter                  | Result                                                                                                                                                                                                                         |
| ------------------------------------------------- | -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `text/markdown`, `text/plain`, `application/json` | `markdown`, `text`, `json` | The text as markdown.                                                                                                                                                                                                          |
| `text/vtt`                                        | `vtt`                      | One time anchor and segment per cue.                                                                                                                                                                                           |
| `application/x-subrip`                            | `srt`                      | One time anchor and segment per cue.                                                                                                                                                                                           |
| `text/csv`                                        | `csv`                      | The first row is the header; each later row is a record of `header: value` lines anchored `{ sheet, range }`. The sheet is the document's id; a blank line is a row with no record; the range is in A1 notation, like `A2:D2`. |

The producer of a converted document is `{ name: "groveindex", version, converter }`. Image and audio bodies are indexed as the media itself. The bytes of extracted assets ride in `assetBytes` (`{ [assetId]: base64 }`).

## Views

GroveIndex splits markdown into `text` views at headings and anchor changes. The default local model allows 256 tokens per view, including the document title, heading path and special tokens. Longer sections split at paragraphs, then sentences, then words where possible. Running prose can overlap by up to 16 tokens within the same section and anchor. Each view carries the anchor in force at its start: the segment covering it, else its heading path `{ section: [...] }`.

MiniLM and full-text search see the same context, for example `Install guide › macOS`. If the complete label will not fit, GroveIndex keeps the nearest headings first. The returned text excludes this added label. Sources without a passage tokenizer use the character-based splitter.

- Segments anchored in time become `transcript` views.
- Segments anchored to a sheet become record `text` views.
- Image assets become `image` views, anchored where the markdown first names the asset. They carry bytes, or only the `sha256`: such a view takes the vector already embedded for an image with that hash, in each space that has one, and has none until that image is embedded.

The whole markdown stays the document's full text.

A hit's `anchor` names the view that matched: `{ page }`, `{ section: [...] }`, `{ startS, endS }`, `{ sheet, range }`, `{ slide }` or `{ fragment }`. It is the canonical anchor without its id; a section is a heading path.

```ts
await index.put({
  id: "report",
  document: {
    markdown: "# Report\n\nIntro.\n\n## Results\n\nRevenue doubled.",
    metadata: { mediaType: "application/pdf", pageCount: 2 },
    anchors: [
      { id: "p1", page: 1 },
      { id: "p2", page: 2 },
    ],
    segments: [
      { start: 0, end: 16, anchors: ["p1"] },
      { start: 18, end: 46, anchors: ["p2"] },
    ],
    assets: [],
    warnings: [],
    producer: { name: "example", version: "1.0.0", converter: "pdf" },
  },
});

const { hits } = await index.find({ words: "revenue doubled" });
// hits[0].anchor is { page: 2 }
```

## Mapped formats

A web scrape or crawl result in the `firecrawl` format, and a retrieve or blob fetch in the `workiq` format, are mapped to documents before they are put. The fields they use are `FORMAT_FIELDS`. [Agent push](agents.md) shows the flows and the mappings.

## Documents in a folder

`gidx index` and `folderSource` read a folder's files as documents. A file with an image extension (`png`, `jpg`, `jpeg`, `webp`, `gif`), an audio extension or a video extension is native: it is embedded as the media itself, as [the folder source](cli.md#gidx-index) describes. Every other file is converted to a canonical document through GroveConvert (`@clockgrove/groveconvert`), so PDF, Word, PowerPoint, Excel (the older `.doc`, `.ppt` and `.xls` included), email, calendars, HTML, subtitles, CSV, XML, YAML and Markdown become searchable by their words. An archive (`.zip`, `.tar`, `.gz`) is indexed by the names of the files in it, not by their contents. Plain text, source code and JSON are read by GroveIndex's own reader. A hit names where it came from: the page, section, slide, sheet range or moment.

The folder source skips Git LFS v1 pointers before conversion or embedding. A text file that merely mentions `https://git-lfs.github.com/spec/v1` is still indexed. When a pointer is present, `syncSource` reports its relative path in `leftOut` with reason `lfs_pointer`. GroveIndex does not fetch LFS content. Once the real content replaces the pointer, the next sync indexes the file as its media kind.

The converter is chosen by id. Converters the call or the collection's settings name run first, for the media types they accept; then GroveConvert's own local choice. A hosted converter, which sends the file off the machine, runs only when named: by the call (`convertWith`, `gidx index --convert-with <id>`) or by the collection's settings (`convertWith` when opening the local index). A file that no converter accepts is indexed by its fields and listed as a warning in `gidx status`.

A scanned PDF with no text layer, and an image, are read by OCR in English on this machine through GroveConvert's LiteParse converter. GroveConvert's install carries LiteParse and the English OCR data, so there is no peer to install, no setup step and nothing fetched while indexing. An image keeps its image view and gains text views. A page OCR still reads no text from carries the `needs_ocr` conversion warning.

Under the state directory, `conversions/` keeps:

- `documents/`: the canonical document and its extracted assets, keyed by the source's sha256, the installed GroveConvert version, the converter's id, its revision and a hash of its options. A file with a kept conversion is not converted again.
- `folders/`: one ledger per folder, holding provenance only: path, sha256, size, media type, converter id and revision, and warnings.

No source file's bytes are kept. Each canonical document from GroveConvert records its package version in `producer.version` and its converter id and revision in `producer.converter`. When the installed GroveConvert version or converter revision changes, the next `gidx index` converts the file again, even when its bytes are unchanged. When a file is deleted or edited, the next `gidx index` deletes the conversion it no longer uses, unless a file in another folder has the same content. [Deleted files](privacy.md#deleted-files) has the details.

## What is kept

Only the canonical document (its markdown, as full text, and its views) and the provenance:

- `sourcePath` (a `file` put on the index's machine) or the caller's id;
- the pushed body's `sha256`, `size` and `mediaType`;
- `converter: { id, revision }`.

There is no copy of the pushed file. Converting it again takes a new `put`.
