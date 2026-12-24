# Recipes

Each recipe is a complete program for one common job. They load the model from `.models`, so run `gidx setup --models .models` first. To try one offline, swap in `new ScriptedEmbedder()`.

- [Index your own catalog](#index-your-own-catalog)
- [Let an agent save what it reads](#let-an-agent-save-what-it-reads)
- [Serve one index to other machines](#serve-one-index-to-other-machines)
- [Keep a copy of the index in object storage](#keep-a-copy-of-the-index-in-object-storage)
- [See the work before a paid transcriber runs](#see-the-work-before-a-paid-transcriber-runs)
- [Search several indexes at once](#search-several-indexes-at-once)
- [Find openly licensed images](#find-openly-licensed-images)
- [Find the odd one out](#find-the-odd-one-out)

## Index your own catalog

Your app already knows its media: rows in a database, files under a content root. Describe them with a `Source`, and `syncSource` embeds only what is new or changed.

```ts
import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { loadSiglip2, openIndex, type Source, syncSource } from "@clockgrove/groveindex";

const root = "assets";
// Your catalog. In a real app this comes from your database.
const catalog = [
  { id: "lamp-1", file: "lamps/red-lantern.png", caption: "red paper lantern", kind: "lamp" },
  { id: "bridge-1", file: "scenes/bridge.png", caption: "stone bridge in fog", kind: "scene" },
];

const source: Source = {
  origin: "catalog",
  async list() {
    return Promise.all(
      catalog.map(async (item) => {
        const { size, mtimeMs } = await stat(join(root, item.file));
        return {
          id: item.id,
          uri: `catalog://${item.id}`,
          path: item.file,
          version: `${size}:${mtimeMs}:${item.caption}`, // changes whenever the content does
          text: item.caption,
          fields: { kind: item.kind, sizeBytes: size },
        };
      }),
    );
  },
  async load(doc) {
    const bytes = new Uint8Array(await readFile(join(root, doc.path)));
    return { bytes, views: [{ view: "", image: bytes }] };
  },
};

const index = await openIndex({
  backend: "local",
  dir: ".catalog-index",
  collection: "catalog",
  embedder: await loadSiglip2(".models"),
  fields: { kind: "string", sizeBytes: "number" },
  source, // find refreshes from it first
});

console.log(await syncSource(index, source));
const { hits } = await index.find({ words: "lantern", where: ["kind=lamp"] });
console.log(hits.map((hit) => hit.id));
```

The first sync embeds every image and caption. A second run with nothing changed writes and embeds nothing. A document you drop from the catalog is removed from the index (`removed: 1`).

## Let an agent save what it reads

An agent that fetches a page can push it into the index with its provenance, then find it later by words. Over MCP this is the `put` tool. In code:

```ts
import { loadSiglip2, openIndex } from "@clockgrove/groveindex";

const index = await openIndex({
  backend: "local",
  dir: ".agent-index",
  collection: "reading",
  embedder: await loadSiglip2(".models"),
  fields: { topic: "string" },
});

await index.put({
  id: "web/harbour-guide",
  markdown: "# Harbour guide\n\n## Moorings\n\nVisitor moorings are on the north wall.",
  fields: { topic: "travel" },
  via: "fetch",
  sourceUri: "https://example.com/harbour",
  retrievedAt: new Date().toISOString(),
});

const { hits } = await index.find({ words: "where can visitors moor" });
for (const hit of hits) console.log(hit.id, hit.view, hit.anchor, hit.provenance.sourceUri);
```

The markdown is split at its headings into `text` views, each anchored by its heading path. When the Moorings passage is the best match, the hit's `anchor` is `{ section: ["Harbour guide", "Moorings"] }`. Putting the same content again writes nothing. `index.remove("web/harbour-guide")` deletes it.

## Serve one index to other machines

The server holds the index and the model. Clients send words and examples, and get hits back.

```ts
import { createKey, loadSiglip2, openIndex, startServer } from "@clockgrove/groveindex";

const index = await openIndex({
  backend: "local",
  dir: ".index",
  collection: "photos",
  embedder: await loadSiglip2(".models"),
  fields: {},
});
const key = createKey({ scope: "read", label: "search" });
const server = await startServer({
  indexes: [index],
  keys: [key.entry],
  host: "0.0.0.0",
  port: 7700,
});
console.log(server.url);
console.log(key.secret); // the clients' key: keep it private
```

On another machine, with `key.secret` in `GROVEINDEX_API_KEY`:

```ts
import { openIndex } from "@clockgrove/groveindex";

const photos = await openIndex({
  backend: "server",
  url: "http://server:7700",
  key: process.env.GROVEINDEX_API_KEY ?? "",
  collection: "photos",
});
const { hits } = await photos.find({ words: "red lantern" });
```

It has the same methods and errors as a local index. Serve over TLS through your own terminator: the server has no TLS. See [HTTP server](server.md).

## Keep a copy of the index in object storage

The index lives in a folder on a local disk. It can keep a copy of that folder in an S3-compatible bucket, such as Cloudflare R2 or Amazon S3 (`s3://`), so that a lost disk loses nothing that was copied. Credentials come only from the environment variables you name.

```ts
import { loadSiglip2, openIndex } from "@clockgrove/groveindex";

const index = await openIndex({
  backend: "local",
  dir: ".index",
  collection: "photos",
  embedder: await loadSiglip2(".models"),
  fields: {},
  store: {
    dir: ".index",
    copy: {
      uri: "s3://my-bucket/groveindex",
      options: { endpoint: "https://s3.example.com", region: "auto" },
      credentialsEnv: { accessKeyId: "S3_ACCESS_KEY_ID", secretAccessKey: "S3_SECRET_ACCESS_KEY" },
    },
  },
});
```

A credential variable that is not set fails with `credential_missing` before anything is opened. One folder writes a copy, and a folder that is no longer its writer refuses writes with `store_locked`. [A copy in a bucket](operations.md#a-copy-in-a-bucket) says when a save is in the copy, how a lost disk is replaced, and how a second server follows the copy.

## See the work before a paid transcriber runs

A transcriber marked `paid` or `leavesMachine` never runs by surprise. `pendingSource` reports its seconds without sending any audio; the sync then names it to allow it.

```ts
import {
  loadSiglip2,
  openIndex,
  pendingSource,
  syncSource,
  type Source,
  type Transcriber,
} from "@clockgrove/groveindex";

declare const source: Source; // your audio library
declare const hostedTranscriber: Transcriber; // { id: "hosted-asr", paid: true, ... }
declare function approvedByUser(seconds: number): Promise<boolean>; // your own prompt

const index = await openIndex({
  backend: "local",
  dir: ".audio-index",
  collection: "interviews",
  embedder: await loadSiglip2(".models"),
  transcriber: hostedTranscriber,
  fields: {},
  source,
});

const work = await pendingSource(index, source);
console.log(`${work.audioWindows} windows, ${work.transcribeS} s to transcribe`);
if (await approvedByUser(work.transcribeS)) {
  await syncSource(index, source, { transcriber: hostedTranscriber.id });
}
```

Without `transcriber: hostedTranscriber.id`, the sync fails with `invalid_input` and `details.reason: "transcriber_not_named"` before writing anything.

## Search several indexes at once

`findAcross` runs one query over local and served indexes and fuses the results. The indexes must have the same spaces, meaning the same embedders at the same revisions, or the search fails with `embedder_changed`.

```ts
import { findAcross, loadSiglip2, openIndex } from "@clockgrove/groveindex";

const embedder = await loadSiglip2(".models");
const mine = await openIndex({
  backend: "local",
  dir: ".index",
  collection: "photos",
  embedder,
  fields: {},
});
const team = await openIndex({
  backend: "server",
  url: "http://server:7700",
  key: process.env.GROVEINDEX_API_KEY ?? "",
  collection: "photos",
});

const { hits } = await findAcross([mine, team], { words: "harbour at dawn", limit: 10 });
for (const hit of hits) console.log(hit.collection, hit.id, hit.score);
```

An example given as `{ id }` or `{ uri }` is looked up in whichever index holds that document's image or audio.

## Find openly licensed images

`searchPublic` asks Openverse and Wikimedia Commons by words (and Unsplash, Pexels or Pixabay when `providers` names them and their keys are set), embeds their thumbnails on this machine, and ranks them. Nothing enters your index. `fusePublic` merges the hits with your own.

```ts
import { readFile } from "node:fs/promises";
import {
  fusePublic,
  loadSiglip2,
  openIndex,
  publicProviders,
  searchPublic,
} from "@clockgrove/groveindex";

const embedder = await loadSiglip2(".models");
const index = await openIndex({
  backend: "local",
  dir: ".index",
  collection: "photos",
  embedder,
  fields: {},
});

const like = { image: (await readFile("my-lantern.png")).toString("base64") }; // never leaves the machine
const pub = await searchPublic(
  { words: "red paper lantern", like, licences: ["cc0", "by"], limit: 10 },
  { embedder, providers: publicProviders() },
);
const own = await index.find({ words: "red paper lantern", like });

for (const item of fusePublic(own.hits, pub.hits, 10)) {
  if (item.source === "public")
    console.log(item.hit.landing, item.hit.licence, item.hit.attribution);
  else console.log(item.hit.id);
}
```

Every public hit carries its licence and an attribution line built from what the provider reported. `pub.calls` lists each HTTP request made, and `pub.paidCalls` counts those that cost money. To keep a hit, `savePublic(hit, { folder, providers })` copies it into the folder with a sidecar of its licence and attribution; the next `gidx index` or `syncSource` with `folderSource` makes those fields searchable. `gidx save-public` does both in one step ([command line](cli.md#gidx-save-public)).

## Find the odd one out

`outliers` orders a set of documents by how far each is from the rest. Use it to spot the image that does not belong in a set.

```sh
gidx outliers tiles/grass-1.png tiles/grass-2.png tiles/grass-3.png tiles/sand-1.png
```

The first line is the most distant document. Only documents with an image or audio view count, so a pushed text-only note is skipped. With fewer than three such documents the ranking is empty.
