# Recipes

Each recipe is a complete program for one common job. They load the model from `.models`, so run `gidx setup --models .models` first. To try one offline, swap in `new ScriptedEmbedder()`.

- [Index your own catalog](#index-your-own-catalog)
- [Let an agent save what it reads](#let-an-agent-save-what-it-reads)
- [Serve one index to other machines](#serve-one-index-to-other-machines)
- [Keep the index in object storage](#keep-the-index-in-object-storage)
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

## Keep the index in object storage

The index's rows can live in an S3-compatible bucket, such as Cloudflare R2 or Amazon S3 (`s3://`). The bucket must support atomic conditional PUTs with `If-None-Match: *` for creation and `If-Match` on an ETag for replacement. Credentials come only from the environment variables you name.

```ts
import { loadSiglip2, openIndex } from "@clockgrove/groveindex";

const index = await openIndex({
  backend: "local",
  dir: ".index",
  collection: "photos",
  embedder: await loadSiglip2(".models"),
  fields: {},
  store: {
    uri: "s3://my-bucket/groveindex",
    options: { endpoint: "https://s3.example.com", region: "auto" },
    credentialsEnv: { accessKeyId: "S3_ACCESS_KEY_ID", secretAccessKey: "S3_SECRET_ACCESS_KEY" },
  },
});
```

A credential variable that is not set fails with `store_settings_invalid` before anything is opened.

### One writer per tenant

Both `openIndex` and the server use a lease at `_groveindex/lease.json` under the tenant's S3 root to coordinate writes across hosts. The object records the holder ID, epoch and expiry. A writer creates it with `If-None-Match: *` and uses `If-Match` on its ETag to renew or take over an expired lease. Keep the hosts' clocks synchronized. Deleting local files cannot bypass the S3 lease.

If another writer holds the lease, the write fails with a retryable `store_locked` (HTTP 409). Wait `details.retryAfterMs` milliseconds before retrying. The holder can renew during writes, so a retry can encounter the same error. The tenant queue shares the lease across writes. Renewals are spaced more than a second apart. The holder checks the remaining time before each step and renews between steps of a multi-table write. A failed renewal stops the write.

On SIGTERM the server stops taking writes, lets the active write settle and releases its lease by expiring the object. This preserves the epoch for the next writer. A direct index close, crash or forced shutdown can leave a live lease. Expiry lets the next writer recover even if the previous one never released it.

A write that fails while it is saved, for instance because the bucket keeps failing or refusing requests, gives up its lease without releasing it. Writes to the tenant then fail with `store_locked` until it expires, up to 60 seconds later. The next write finishes what was saved in part.

Each takeover increments the lease epoch. Before changing tables, the writer records the intended changes and epoch in the tenant's S3 journal. A stalled writer can still finish one table commit after its last lease check, even after another writer takes over. On takeover, the new holder checks table versions against the journal's recorded versions and epochs, restores affected tables to their last confirmed versions and replays interrupted work. A late commit that lands after this check may remain until the next takeover.

### S3 write lease timing

The S3 lease defaults to **60 seconds** with a **30-second budget per write step**. These values are provisional pending measurements on Dedicated R2 in #174.

The longest single-table Lance commit in one run against a local S3 emulator was **111 ms**. Creating a table of 100,000 synthetic text documents took 111 ms, merging updates to all documents took 108 ms, and deleting them took 16 ms. The budget leaves room for slower writes, but this loopback sample cannot predict remote latency. Run `node scripts/measure-commit.ts` from the repository root to repeat the measurement.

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

const example = { image: (await readFile("my-lantern.png")).toString("base64") }; // never leaves the machine
const pub = await searchPublic(
  { words: "red paper lantern", example, licences: ["cc0", "by"], limit: 10 },
  { embedder, providers: publicProviders() },
);
const own = await index.find({ words: "red paper lantern", like: example });

for (const item of fusePublic(own.hits, pub.hits, 10)) {
  if (item.source === "public")
    console.log(item.hit.landing, item.hit.licence, item.hit.attribution);
  else console.log(item.hit.id);
}
```

Every public hit carries its licence and an attribution line built from what the provider reported. `pub.calls` lists each HTTP request made, and `pub.paidCalls` counts those that cost money. To keep a hit, `savePublic(hit, { folder, providers })` copies it into the folder with a sidecar of its licence and attribution; the next `gidx index` or `syncSource` with `folderSource` makes those fields searchable. `gidx save` does both in one step ([command line](cli.md#gidx-save)).

## Find the odd one out

`rank` orders a set of documents by how far each is from the rest. Use it to spot the image that does not belong in a set.

```sh
gidx rank tiles/grass-1.png tiles/grass-2.png tiles/grass-3.png tiles/sand-1.png
```

The first line is the most distant document. Only documents with an image or audio view count, so a pushed text-only note is skipped. With fewer than three such documents the ranking is empty.
