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

The markdown is split into `text` views at headings, at anchor changes and at paragraphs past 2,000 characters. Each view carries the anchor in force at its start: the segment covering it, else its heading path `{ section: [...] }`.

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

## What is kept

Only the canonical document (its markdown, as full text, and its views) and the provenance:

- `sourcePath` (a `file` put on the index's machine) or the caller's id;
- the pushed body's `sha256`, `size` and `mediaType`;
- `converter: { id, revision }`.

There is no copy of the pushed file. Converting it again takes a new `put`.
