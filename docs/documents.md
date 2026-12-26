# Documents

What a document is inside GroveIndex: how text, files and canonical JSON arrive, how they are cut into the passages a search finds, and what is kept of them.

```ts
await index.put({ id: "notes/1", markdown: "# Harbour at dawn\n\nA red lantern." }); // text
await index.put({ id: "report", bytes: toBase64(pdf), mediaType: "application/pdf" }); // a file's bytes
```

Every document `put` into an index is a canonical document, as GroveConvert defines it. The format and its JSON Schema are in the package [`@clockgrove/groveconvert`](https://www.npmjs.com/package/@clockgrove/groveconvert) and its repository [clockgrove/groveconvert](https://github.com/clockgrove/groveconvert); the README's [Canonical document](https://github.com/clockgrove/groveconvert#canonical-document) section describes it. The package exports the schema as `canonicalDocumentSchema` (JSON Schema draft 2020-12) and the types `CanonicalDocument`, `Anchor`, `Segment` and `Asset`. GroveIndex imports both and defines no format of its own.

## Fields

| Field | Holds |
| --- | --- |
| `markdown` | The document's full text. |
| `metadata` | Facts about the source, such as `mediaType` and `pageCount`. |
| `anchors` | Places in the source, each with an `id`: a page, a section, a time range, a sheet and range, a slide or a fragment. |
| `segments` | Spans of the markdown (offsets) tied to an anchor id. |
| `assets` | Images and other files pulled out of the source, each with an id and a `sha256`. |
| `warnings` | What the converter could not carry over. |
| `producer` | What made the document: `{ name, version, converter, leavesMachine }`. |

## How a document arrives

- `document`: canonical JSON, as GroveConvert makes it. Text inside raw HTML blocks in its markdown is not searched: GroveConvert turns such blocks into Markdown, so send HTML-bearing Markdown as `markdown`. The JSON is checked against the schema and its cross-references: segment offsets lie inside the markdown and the anchor ids exist. A failure is `invalid_input` naming the path.
- `markdown`: converted by GroveConvert, as a Markdown file in a folder is. A block of YAML `key: value` pairs between `---` lines at the very start is front matter and leaves the text: only its `title` is still searched, and `find` and `get` do not return the block. Any other text between such lines stays, with the warning `frontmatter_invalid`. To keep and search its words, send the text as `bytes` with `mediaType: "text/plain"`; its Markdown then counts as plain characters, so `#` makes no heading. A picture embedded as `data:` stays in the text with all of its data, and a server can refuse a document with tens of megabytes of it with `decode_failed`. Send pictures as documents of their own.
- `bytes` with `mediaType`, or a `file`: converted by GroveConvert, whose [formats](https://github.com/clockgrove/groveconvert/blob/main/docs/formats.md) say what each kind of file becomes. For `bytes` declared as `text/plain` or `text/markdown`, the declared type decides how GroveConvert reads the text, even if it starts with `%PDF-` or `{\rtf1`. Binary data declared as text is refused. GroveConvert checks the content of a `file`, a fetched `url` or a blob supplied by `sha256` even when labelled as text. A `file` needs no media type because its bytes and name tell it. The document's id plays no part.

Image and audio bodies are indexed as the media itself. The bytes of extracted assets ride in `assetBytes` (`{ [assetId]: base64 }`).

## Views

GroveConvert cuts a document into passages, and each becomes a `text` view. A passage stays under one heading and on one page, slide or sheet. The default local model allows 256 tokens per view, including the document title, heading path and special tokens. A longer paragraph is cut at a sentence, else at a space, and the next passage can repeat its last 16 tokens. A hosted model's passages hold up to 1,000 characters, title and headings included, and can repeat the last 62. Without any passage model, a passage holds up to 2,000 characters and is embedded alone. Each view carries the page, slide or cells it came from, else its heading path `{ section: [...] }`.

A hit's text is Markdown. What is embedded is its plain text, in which each row of a table names its columns, after the title and headings, for example `Install guide › macOS`. If the complete label will not fit, GroveIndex keeps the nearest headings first. The returned text excludes this added label.

- Segments marked `source: "generated"` become `generated` views, with or without a time anchor. Their words stay out of the surrounding `text` passages.
- Other segments anchored in time become `transcript` views.
- Remaining segments anchored to a sheet become record `text` views.
- A picture embedded in Markdown or HTML as a `data:` URL becomes an image asset. The text names it, as in `![A card](image1.png)`, and leaves its data out.
- Image assets become `image` views, anchored where the markdown first names the asset. They carry bytes, or only the `sha256`: such a view takes the vector the collection already has for an image with that hash, in each space that has one, and has none until that image is embedded.

The whole markdown stays the document's full text.

A hit's `anchor` names the view that matched: `{ page }`, `{ section: [...] }`, `{ startS, endS }`, `{ sheet, range }`, `{ slide }` or `{ fragment }`. It is the canonical anchor without its id; a section is a heading path. Inside an email's attachment it also carries `attachment: [names…]`, outermost first, beside its own place (`{ page: 2, attachment: ["report.pdf"] }`) or, with no place of its own, with an empty section (`{ section: [], attachment: ["notes.txt"] }`).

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
    producer: { name: "example", version: "1.0.0", converter: "pdf", leavesMachine: false },
  },
});

const { hits } = await index.find({ words: "revenue doubled" });
// hits[0].anchor is { page: 2 }
```

## Mapped formats

A web scrape or crawl result in the `firecrawl` format, and a retrieve or blob fetch in the `workiq` format, are mapped to documents before they are put. The fields they use are `FORMAT_FIELDS`. [Agent push](agents.md) shows the flows and the mappings.

## Documents in a folder

`gidx index` and `folderSource` read a folder's files as documents:

- **Images, audio and video.** A file with an image extension (`png`, `jpg`, `jpeg`, `webp`, `gif`), an audio extension or a video extension is native: it is embedded as the media itself, as [the folder source](cli.md#audio-video-and-documents) describes.
- **Every other file** is converted to a canonical document through GroveConvert (`@clockgrove/groveconvert`), so PDF, Word, PowerPoint, Excel (the older `.doc`, `.ppt` and `.xls` included), email, calendars, HTML, subtitles, CSV, JSON, XML, YAML, Markdown, source code and plain text become searchable by their words. A hit names where it came from: the page, section, slide, sheet range or moment.
- **An archive** (`.zip`, `.tar`, `.gz`) is indexed by the names of the files in it, not by their contents.
- **An email's** own text and its attachments are searched, to the depth GroveConvert reads (3 by default). An attachment is a passage of the email: the hit's `id` is the email, and its `anchor` names the attachment. `gidx find` prints such a place as `in report.pdf, page 2`. Pictures inside an attachment are not embedded. The `ext` and `media` filters apply to the email, so `ext = "pdf"` does not match an email with a PDF attached.
- **An attachment GroveConvert cannot read** is reported through its warnings (`attachment_not_converted`, `attachment_unreadable`, `max_attachment_depth`), which `status` lists prefixed `In attachment "<name>": `. Nothing reads it another way.

The folder source skips Git LFS v1 pointers before conversion or embedding. A text file that merely mentions `https://git-lfs.github.com/spec/v1` is still indexed. When a pointer is present, `syncSource` reports its relative path in `leftOut` with reason `lfs_pointer`. GroveIndex does not fetch LFS content. Once the real content replaces the pointer, the next sync indexes the file as its media kind.

The converter is chosen by id. Converters the call or the collection's settings name run first, for the media types they accept; then GroveConvert's own local choice. A hosted converter, which sends the file off the machine, runs only when named: by the call (`convertWith`, `gidx index --convert-with <id>`) or by the collection's settings (`convertWith` when opening the local index). A file that no converter accepts is indexed by its fields and listed as a warning in `gidx status`.

A scanned PDF with no text layer, and an image, are read by OCR in English on this machine through GroveConvert's LiteParse converter. GroveConvert's install carries LiteParse and the English OCR data, so there is no peer to install, no setup step and nothing fetched while indexing. An image keeps its image view and gains text views. A page on which OCR finds no text carries the `no_text_found` conversion warning, and one that OCR did not run on carries `needs_ocr`.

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
