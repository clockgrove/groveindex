# Search bench

The bench measures GroveIndex search on a labelled library of images. It lives in `bench/`.

## Method

The labelled library is about 300 of 1,728 CC0 Kenney sprite, icon and tile images. They are stratified across every category and pack. Images are fetched from the pack zips by `url#path_in_pack`, checked against their sha256, and never committed.

- The by-look measures search the full library, `bench/inventory-full.csv`, where their bars were set. Each of the 300 labelled images is a query, left out of its own results.
- Every 16-px image is a tile, so `look-pixel16` is recall@10, not a category share.
- The by-words measures and the filters check run on the 300 labelled images.

The bench measures what callers get. Each run syncs the library with `syncSource` into `openIndex({ backend: "local" })` over a LanceDB store (`LanceStore`) in a temporary folder. It answers every query with `Index.find`. The per-ranking lists (image vector, card-text vector, full text) are read from each hit's `signals`. The timed store is padded to 10,000 rows. `freshness-2000` times the check `find` runs before it answers, alone: the index engine's refresh of 2,000 unchanged files in their own collection, which must write and remove nothing.

Speed bars count only on the 24-thread reference box.

**Precision.** With about 300 labelled images, each quality measure is precise to roughly ±0.05. A miss within 0.05 is re-run once on the reference box before it counts, and nothing else is re-run.

Run it:

```sh
node bench/run.ts --embedder siglip2 --models <dir> --fail-on-miss
```

It exits 1 when a bar is missed. `--fixture` runs offline on a 20-image synthetic fixture with the scripted embedder.

## Bars

Quality bars are the original spike's measured values minus two standard errors, rounded down to 0.05. Speed bars are measured on the 24-thread reference box. "Shipped mode" means the fused ranking `find` returns. `bench/bars.ts` parses this table. A row is `| id | measure | bar | where |`.

| Id               | Measure                                                 | Bar       | Where         |
| ---------------- | ------------------------------------------------------- | --------- | ------------- |
| look-category    | By look: at least 3 of the top 5 share the category     | >= 0.85   | dispatch      |
| look-recall10    | By look: recall@10, same pack and category              | >= 0.65   | dispatch      |
| look-pixel16     | By look: recall@10 on 16-px pixel art                   | >= 0.50   | dispatch      |
| words-image-p5   | By words, P@5: image vector only                        | >= 0.45   | dispatch      |
| words-shipped-p5 | By words, P@5: shipped mode                             | >= 0.65   | dispatch      |
| filters-rebuild  | Filters return only matching rows; rebuild is identical | = 100%    | test          |
| text-query-p95   | Text query p95                                          | <= 150 ms | reference box |
| image-query-p95  | Image query p95                                         | <= 500 ms | reference box |
| search-10k       | Search over 10,000 documents, fresh                     | < 1000 ms | reference box |
| indexing         | Indexing, per image                                     | <= 150 ms | reference box |
| freshness-2000   | Freshness, no changes, 2,000 files                      | <= 100 ms | reference box |

`words-shipped-p5` was set from the first run on the judged labels: 0.736, standard error 0.036, so 0.65.

## Relevance

By-words relevance is a model's judgement of each image against each written query.

- The queries are in `bench/queries.ts`. A person wrote them. None is taken from a file name.
- Card texts are written from the images by a vision model that never sees the file name (`bench/write-card-texts.ts`).
- Candidates are pooled: the union of the top `POOL_DEPTH = 10` of every by-words ranking, by the embedder recorded as `pooledBy`. The bench scores the top 5. Ten leaves room for rankings to move.
- A vision model judges each candidate through structured output (`STRUCTURED_JUDGE_MODEL`, `bench/relevance.ts`) and gives a probability. The manifest keeps each probability.
- `judge-relevance.ts --judge decision` asks one of the gateway's decision models instead (`DECISION_JUDGE_MODEL`, `bench/model-client.ts`), as one boolean question with the image. The decision models did not pass the spot-check on this library's small sprites, so the committed judgements come from the structured judge, the default.
- A judged image is relevant at a probability of at least `RELEVANT_AT = 0.5`.
- A query with fewer than `MIN_RELEVANT = 3` relevant images is reported as dropped and left out.
- An image in a top 5 that was never judged counts as not relevant.
- The bench refuses to score by words while a query is unpooled, pooled by another embedder, or has an unjudged candidate.
- A query with fewer than five relevant images divides P@5 by its relevant count.

The paid steps (card texts and judgements) go through the bench's model client, `bench/model-client.ts`. It uses the AI SDK through the AI Gateway. The key is read from `AI_GATEWAY_API_KEY`. The endpoint may be set with `AI_GATEWAY_BASE_URL`. The client refuses before any request when there is no key. `--max-calls` caps each run: 700 vision calls and 2000 judge calls by default. Both steps save the manifest after every answer.

## Inventory and manifest

`bench/inventory.csv` and `bench/inventory-full.csv` have the columns `sha256,pack,path_in_pack,category,width,height,pixel_art`. Each row is one image. Its id is `kn-` and the first 10 hex characters of its sha256.

`bench/build-manifest.ts` reads them with a short parser of fixed shape: seven known columns. A CSV library would be the bench's only dependency for it.

The manifest, `bench/manifest.json`, has the format `groveindex-bench/1`. It holds:

- the images, each with its url, sha256, size and card text (with model, prompt key and date);
- the labels: category, pack and pixel art;
- the look queries;
- the written queries, each with its candidates, `pooledBy` and judgements.

## Store

The bench indexes into GroveIndex's LanceDB store (`LanceStore`). It is LanceDB 0.42.1 with its `apache-arrow` peer pinned exactly (see `package.json`). It is the store callers get from `openIndex` by default. Nothing in the bench uses another store.

## Remote store round trip

```sh
node bench/remote.ts
```

This writes the labelled library's index to an object-store bucket under a fresh prefix, `groveindex-bench/<UTC time>-<random>`. It rebuilds the index, then reads it back from a fresh read-only index. It fails if any search differs from a local index, including a search that throws on either side. Once it has compared, it drops every table it wrote under the prefix, whether it passed or failed; `--keep` leaves them for a look.

Environment:

- `BENCH_REMOTE_BUCKET`: a bucket name, or a `file://` folder.
- `BENCH_REMOTE_ENDPOINT`: the endpoint.
- `BENCH_REMOTE_REGION`: optional, default `auto`.
- `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY`: the credentials.

`--fixture` runs on the fixture with the scripted embedder.

## Hand-run workflows

`bench/workflows/search-bench.yml` runs the bench's three steps by hand (card texts, relevance, bench) and fails on a missed bar. `bench/workflows/search-remote.yml` runs the remote-store round trip against a real bucket. Each is a complete GitHub Actions workflow, run once it is placed under `.github/workflows/`. They read the secrets `AI_GATEWAY_API_KEY`, `BENCH_REMOTE_BUCKET`, `BENCH_REMOTE_ENDPOINT`, `BENCH_REMOTE_ACCESS_KEY_ID` and `BENCH_REMOTE_SECRET_ACCESS_KEY`.
