# GroveIndex

Local-first search for any media library, by words or by example, for people and agents.

GroveIndex indexes a collection of media files and ranks them by words, by an example image, or both. It runs on your machine with a pinned local model, and any app can use it. [Assetgrove](https://github.com/clockgrove/assetgrove) is a reference consumer.

Setup downloads the pinned SigLIP2 model once: 689,657,771 bytes.

GroveIndex is in development and not yet published.

## Use

An app declares its collection's fields (`string`, `number`, `strings` for a string list, `version` for a string whose `<` and `>` order as versions), and hands GroveIndex its documents through its own `Source`: each with an id, a URI, the media's path, size and modification time, text, and field values.

```ts
import { SearchIndex, ScriptedEmbedder, treeKey } from "groveindex";

const index = await SearchIndex.open({
  dir: ".index", // the store folder; it holds the write lock
  embedder: new ScriptedEmbedder(), // or loadSiglip2(modelsDir) after setupModel({ modelsDir })
  source, // { list(), load(doc), head?(), changedSince?(commit), clean?() }
  fields: { kind: "string", widthPx: "number", tags: "strings", release: "version" },
  tree: treeKey(folder),
});
await index.index();
await index.find({ words: "red lantern", where: ["widthPx>=64", "tags=night"], limit: 10 });
await index.find({
  like: { image: bytes },
  filter: [{ field: "kind", op: "in", value: ["lamp"] }],
});
```

`find` ranks by words, by an example (`like` a stored document's `id` or `uri`, or raw image bytes) or both fused by Reciprocal Rank Fusion (`rrf`, exported for an app's own rankings). With `{ also: [otherIndex] }` one query ranks across several stores (`openStore` opens one in memory, in a folder, or at an `s3://`, `gs://` or `az://` URI with credentials read from named environment variables). Under a paid embedder (`embedder.paid`), a query embeds nothing: words rank by full text and an example image's vector is found by its content hash. `status()`, `pending()` (what an index would embed, counted without embedding) and `outliers(ids)` (a set ranked by distance) complete the index. A changed field declaration starts a fresh index rebuilt from the source; older layouts are never read.

Model setup (`setupModel`) downloads the pinned model through the download function the caller passes, or GroveIndex's own `pinnedDownload`, which checks each file's pinned hash, falls back to the mirror when the primary host fails, and skips a file already present. `node scripts/pin-model.ts` re-pins the manifest's revision, sha256 values and byte sizes.

## License

MIT. See [LICENSE](LICENSE).
