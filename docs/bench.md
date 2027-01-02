# Search bench

How well and how fast GroveIndex searches, how that is measured, and how to run each measurement yourself. The results come first, and each links to its method and its conditions. The code is in `bench/`.

## Results

**A server on Cloudflare**, `standard-4`, full image with the local models, 200 searches 4 at a time, on 2026-12-25 ([all rows and conditions](#measured-on-cloudflare)):

| What | Result | Conditions |
| --- | --- | --- |
| Search by words, 95% within | 505 ms with 10,000 documents, 736 ms with 100,000 | The newer processors. On an older, shared one 100,000 took 1,402 to 1,744 ms: Cloudflare picks the machine. |
| Search with an example image, 95% within | 647 ms with 10,000 documents, 809 ms with 100,000 | The same. 1,887 to 2,296 ms on the older processor. |
| 1,000,000 documents, 95% within | 1,566 ms by words, 1,122 ms with an image | In Docker with 8 processors and 24 GiB, as the index is larger than a Cloudflare container's disk. |
| A save while searches go on, 95% within | 1,769 to 2,585 ms with 100,000 documents, of which 1,250 ms or less without the upload to the bucket | Notes put one after the other, on the newer processor. 6,559 to 8,906 ms on the older one. |
| Nearest documents found through the vector indexes | At least 99.5% of the ten nearest | Compared with every vector. |
| First search after the server is killed | 30 s with 10,000 documents, 58 to 129 s with 100,000 | The new server downloads the index, 459 MB and 4,641 MB. |
| Answered writes lost in 11 kills | None | The `proof` run. |
| Four hours of mixed work | No request failed | 10,000 documents. |

**Search quality**, with the default local models:

| What | Result | Where |
| --- | --- | --- |
| Documents: right document in the first ten | 0.9970 of 335 questions, mean reciprocal rank 0.9213 | [Document bars](#document-bars) |
| Documents: first hit is the right document and place | 79.7%, and 88% to 93% with the hosted rerankers of the `gateway` and `cloudflare` routes that have built-in settings | [Rerankers](#rerankers) |
| Seven languages: mean reciprocal rank | 0.949 in English, 0.842 to 0.932 in the other six | [Language bench](#language-bench) |
| Sound, speech and video: recall@10 | 1.000 for each, on 25 queries | [Media bars](#media-bars) |
| Images: the bars a run must meet | By look, recall@10 of at least 0.65; by words, P@5 of at least 0.65 | [Bars](#bars) |

**The store**, on a local disk:

| What | Result | Where |
| --- | --- | --- |
| Vector index, 850,000 texts | The same 10 rows as comparing every vector, in 11 ms, from an index of 215 MB | [Vector index](#vector-index) |
| A patch of 10 documents among 10,000 | Answered in 137 ms, visible to a search in 165 ms (medians) | [Patches of declared fields](#patches-of-declared-fields) |
| One commit forced to the disk | 21 to 57 ms (median of each of four runs) | [Commits to a folder](#commits-to-a-folder) |

| To run | Read |
| --- | --- |
| The image bench | [Method](#method), below |
| Documents, rerankers, text models, hosted embedders | [Document bench](#document-bench) |
| Languages | [Language bench](#language-bench) |
| Sound, speech and video | [Media bench](#media-bench) |
| A deployed server | [Cloudflare container](#cloudflare-container), [Reproduce the numbers](#reproduce-the-numbers) |

## Method

The image bench measures search on a labelled library of images.

The labelled library is at least 300 openly licensed images from Wikimedia Commons, in six kinds: photo, screenshot, diagram, illustration, icon and pixel art. A person picked them (`bench/sources.json`). Each carries one kind and one group, what it shows. It now holds 316 images in 45 groups (44 group names: `animals` is a group of illustrations and a group of pixel art): 78 photos, 51 screenshots, 56 diagrams and charts, 42 illustrations, 48 icons and 41 pixel-art images. 203 are CC0 1.0 and 113 CC BY (2.0, 3.0 or 4.0), each credited in `bench/ATTRIBUTION.md`. The pixel-art images are drawn in visible square pixels: planets, symbols, plain shapes, map symbols, animals, everyday objects and small scenes. The library must hold at least 300 images, no kind more than a quarter of them, pixel art at most a sixth, and every group, counted within its kind, at least 3 images (`libraryProblems`, `bench/manifest.ts`). Images are fetched by URL, checked against their sha256, and never committed.

- The by-look measures search the labelled library itself. Each image is a query, left out of its own results. Two images look alike when they share the kind and the group. `look-category` is the share of queries with at least 3 of the top 5 of the same kind. `look-recall10` is recall@10 on the same kind and group. `look-pixel16` is recall@10 on the pixel-art kind.
- The by-words measures and the filters check run on the same images.
- The report also gives recall@10 and mean reciprocal rank per kind, by look and by words (the `perKind` line). No bar reads them.

The bench measures what callers get. Each run syncs the library with `syncSource` into `openIndex({ backend: "local" })` over a LanceDB store (`LanceStore`) in a temporary folder. It answers every query with `Index.find`. The per-ranking lists (image vector, card-text vector, full text) are read from each hit's `signals`. The timed store is padded to 10,000 rows. `freshness-2000` times the check `find` runs before it answers, alone: the index engine's refresh of 2,000 unchanged files in their own collection, which must write and remove nothing.

Speed bars count only on the 24-thread reference box.

**Precision.** With at least 300 labelled images, each quality measure is precise to roughly ±0.05. A miss within 0.05 is re-run once on the reference box before it counts, and nothing else is re-run.

Run it:

```sh
node bench/run.ts --embedder siglip2 --models <dir> --fail-on-miss
```

It exits 1 when a bar is missed. `--fixture` runs offline on a 24-image synthetic fixture with the scripted embedder.

## Bars

Quality bars are the original spike's measured values minus two standard errors, rounded down to 0.05. Speed bars are measured on the 24-thread reference box. "Shipped mode" means the fused list `find` returns for the query's one input (its words, or one example image). `bench/bars.ts` parses this table. A row is `| id | measure | bar | where |`.

| Id | Measure | Bar | Where |
| --- | --- | --- | --- |
| look-category | By look: at least 3 of the top 5 share the kind | >= 0.85 | dispatch |
| look-recall10 | By look: recall@10, same kind and group | >= 0.65 | dispatch |
| look-pixel16 | By look: recall@10 on pixel art | >= 0.50 | dispatch |
| words-image-p5 | By words, P@5: image vector only | >= 0.45 | dispatch |
| words-shipped-p5 | By words, P@5: shipped mode | >= 0.65 | dispatch |
| filters-rebuild | Filters return only matching rows; rebuild is identical | = 100% | test |
| text-query-p95 | Text query p95 | <= 150 ms | reference box |
| image-query-p95 | Image query p95 | <= 500 ms | reference box |
| search-10k | Search over 10,000 documents, fresh | < 1000 ms | reference box |
| indexing | Indexing, per image | <= 150 ms | reference box |
| freshness-2000 | Freshness, no changes, 2,000 files | <= 100 ms | reference box |
| media-sound-recall10 | Sound: recall@10 | >= 0.85 | dispatch |
| media-sound-mrr | Sound: mean reciprocal rank | >= 0.55 | dispatch |
| media-sound-moment | Sound: moment accuracy | >= 0.90 | dispatch |
| media-speech-recall10 | Speech: recall@10 | >= 0.85 | dispatch |
| media-speech-mrr | Speech: mean reciprocal rank | >= 0.50 | dispatch |
| media-speech-moment | Speech: moment accuracy | >= 0.85 | dispatch |
| media-video-recall10 | Video: recall@10 | >= 0.85 | dispatch |
| media-video-mrr | Video: mean reciprocal rank | >= 0.80 | dispatch |
| media-video-moment | Video: moment accuracy | >= 0.65 | dispatch |

`words-shipped-p5` was set from the first run on the judged labels: 0.736, standard error 0.036, so 0.65.

## Relevance

By-look relevance is the label: two images are relevant to each other when they share the kind and the group.

By-words relevance is a model's judgement of each image against each written query.

- The 67 queries are in `bench/queries.ts`: 18 photo, 9 screenshot, 11 diagram, 9 illustration, 10 icon and 10 pixel art. A person wrote them, each naming the kind it is about. None is taken from a file name.
- Card texts are written from the images by a vision model that never sees the file name (`bench/write-card-texts.ts`). Its prompt describes the image as an item in a person's media library.
- Candidates are pooled: the union of the top `POOL_DEPTH = 10` of every by-words ranking, by the embedder recorded as `pooledBy`. The bench scores the top 5. Ten leaves room for rankings to move.
- A vision model judges each candidate through structured output (`STRUCTURED_JUDGE_MODEL`, `bench/relevance.ts`) and gives a probability. The question is whether the person searching their own media library would want this image. The manifest keeps each probability.
- `judge-relevance.ts --judge decision` asks one of the gateway's decision models instead (`DECISION_JUDGE_MODEL`, `bench/model-client.ts`), as one boolean question with the image. The judgements come from the structured judge, the default.
- A judged image is relevant at a probability of at least `RELEVANT_AT = 0.5`.
- A query with fewer than `MIN_RELEVANT = 3` relevant images is reported as dropped and left out.
- An unjudged image in a local top 5 counts as not relevant. The Cloudflare comparison refuses to score an unjudged Qwen top-five result.
- The bench refuses to score by words while a query is unpooled, pooled by another embedder, or has an unjudged candidate.
- A query with fewer than five relevant images divides P@5 by its relevant count.

The committed manifest holds no card texts or judgements: the hosted run, `bench/workflows/search-bench.yml`, writes them, and without them the bench refuses to score by words. The image quality bars were set on an earlier library, so the page gives the bars for images and no measured scores.

The paid steps (card texts and judgements) go through the bench's model client, `bench/model-client.ts`. It uses the AI SDK through the AI Gateway. The key is read from `AI_GATEWAY_API_KEY`. The endpoint may be set with `AI_GATEWAY_BASE_URL`. The client refuses before any request when there is no key. `--max-calls` caps each run: 700 vision calls and 2000 judge calls by default. Both steps save the manifest after every answer.

## Sources and manifest

`bench/sources.json` is the list of picks: for each image, its stable id, Commons file, kind and group. A new pick without an id gets one from the first ten hex digits of the original’s sha256, prefixed with `cm-`. Keep that id with the pick when a file moves. A rebuild stops and names the id if its original differs from the previous manifest, before reusing card texts or judgements. `bench/build-manifest.ts` resolves each file through the Commons API and downloads it. It keeps only files under CC0 or CC BY, and refuses any other licence, share-alike included. A CC BY file must name its creator. It writes `bench/manifest.json` and `bench/ATTRIBUTION.md`, which credits every image with its creator, licence and source page. Every request names the bench and the project's address in its User-Agent, as Wikimedia's robot policy asks; Wikimedia answers a generic one 429.

`bench/fetch.ts` checks the sha256 of the original from `upload.wikimedia.org`, including on cache hits. It keeps originals as `<id>.bin` and requests one at a time, spacing starts at least a second apart and retrying 429 and 503 responses up to six times. A digest mismatch names the picture and stops the run.

The manifest records the dimensions used for search. Sharp renders SVGs as PNGs in a separate process. Its Fontconfig file selects only the pinned regular and bold Noto Sans fonts (including Arabic, Malayalam and Telugu). The Malayalam chart uses 12px text in SVG coordinates to keep the labels clear of the connector lines. Sharp scales wide rasters locally. Both use the recorded 500-pixel width and corresponding height. Smaller rasters pass through unchanged. Regenerating a Commons thumbnail cannot change the pinned bytes. The GitHub CI workflow runs `test/integration/bench-pictures.test.ts` when that test changes and on manual dispatch. It reports how many originals passed the digest and search size checks without loading models.

The manifest, `bench/manifest.json`, has the format `groveindex-bench/1`. It holds:

- the images, each with its url, sha256, size, licence and credit, and, once written, its card text (with model, prompt key and date);
- the labels: kind and group;
- the written queries, each with its kind and, once pooled and judged, its candidates, `pooledBy` and judgements.

## Compare local execution providers

After `gidx setup`, run the media and document fixtures with the installed local models on CPU and then with automatic acceleration. Use the same models directory and speech choice for both runs.

```sh
node scripts/compare-device.ts
node scripts/compare-device.ts --models <dir>
```

Check the reported providers to see whether the automatic run used [acceleration](models.md#hardware-acceleration). A machine without a usable accelerator compares CPU against CPU. The command fails if the ordered hits or their anchors differ, vector lengths differ, any coordinate is non-finite or the absolute difference in any coordinate exceeds `0.0001`.

`node scripts/compare-device.ts --scripted` runs the offline self-test with small ONNX Identity graphs on CPU for both passes. Each pass uses a temporary models directory and runs fixture image, audio and text features, speech bytes and reranker scores through native sessions. This checks the comparison path, not model quality or GPU parity. It needs no downloaded weights.

## Document bench

Run from the checkout with Node 26 or later.

```sh
node bench/documents/run.ts --fixture
node src/cli.ts setup
node bench/documents/run.ts
```

The fixture runs offline with two temporary Markdown files and the scripted embedder. It exercises the conversion, indexing and search path in the tests. For the full run, install the default local models once with the setup command above. The runner opens the same local index configuration as the CLI, loading the Bekko text encoder, SigLIP2 and CLAP from the models folder (overridable with `GROVEINDEX_MODELS`). It downloads 19 files from pinned URLs, checks each SHA-256 before writing it, then syncs the folder through GroveConvert into a fresh local index. The files and index live in a temporary directory removed after the run. Only labels, credits and measurements live in the repository.

Each query runs in `hybrid`, `keyword` and `vector` mode. `byMode` reports quality and the observed signals for each. The offline test checks the answering sections and signal families in all three modes. The full run compares hybrid quality (`quality`) with the document bars.

### Documents and labels

The attribution files under `bench/documents/` double as download manifests. Each gives the title, author, licence, licence link, source URL and digest for each file.

- [office.json](../bench/documents/office.json) covers Microsoft MarkItDown's MIT-licensed Word documents, PowerPoint slides and Excel workbooks.
- [pdf.json](../bench/documents/pdf.json) covers Posit's text-layer reference sheets (CC BY-SA in the footers and CC BY 4.0 in the repository) and the Forat Electronics scan (CC BY-SA 3.0 in OCRmyPDF's REUSE metadata).
- [web.json](../bench/documents/web.json) covers the Markdown Open Source Guides (CC BY 4.0) and Creative Commons HTML legal texts (CC0 1.0).

Each matching `*-queries.json` pairs written questions with the file and location containing the answer. Labels come from reading the sources and checking converted locations, using the transcription for the scan. Literal questions use words from the source. Paraphrases ask for the same sort of information in different language, often with little vocabulary in common. Where the paper and slides overlap, the question can specify which one to consult.

[keyword-queries.json](../bench/documents/keyword-queries.json) holds 135 short searches for words that stand in the documents: names, ids, codes, rare words, phrases and single words. In `name-many` and `code-many`, the word stands in several places. In `name-plus`, a name comes with other words.

### Document bars

Every question searches the entire index. Recall@10 averages the fraction of relevant documents in the first ten distinct documents. MRR averages the reciprocal rank of the first relevant document across the full ranking, with zero for a miss. Anchor accuracy counts questions whose first hit has both the right document and the answering page, section path or slide, or an overlapping cell range on the right sheet. A missing anchor misses. Format groups use the answer's format and keep the global ranking.

The baseline below used the default local setup on Linux with Node 26.15.0 and GroveConvert 1.7.1. Bekko embeds each passage with its title and heading path. Values are rounded here. The full run exits unsuccessfully if a group is missing, a count changes or any quality measure falls below its exact [bar](../bench/documents/bars.json). Use `node bench/documents/run.ts --measure` to collect a candidate baseline without comparing it. Review the report's `quality` object before updating the bars.

| Group | Questions | Recall@10 | MRR | Anchor accuracy |
| --- | ---: | ---: | ---: | ---: |
| Overall | 335 | 0.9970 | 0.9213 | 0.7970 |
| literal | 101 | 1.0000 | 0.9851 | 0.9307 |
| paraphrase | 99 | 0.9899 | 0.7733 | 0.5354 |
| name | 13 | 1.0000 | 1.0000 | 1.0000 |
| id | 17 | 1.0000 | 0.9706 | 0.9412 |
| code | 18 | 1.0000 | 0.9213 | 0.7778 |
| rare | 25 | 1.0000 | 1.0000 | 1.0000 |
| phrase | 22 | 1.0000 | 1.0000 | 1.0000 |
| name-many | 11 | 1.0000 | 1.0000 | 0.5455 |
| code-many | 5 | 1.0000 | 1.0000 | 1.0000 |
| one-word | 11 | 1.0000 | 0.9545 | 0.6364 |
| name-plus | 13 | 1.0000 | 1.0000 | 0.9231 |
| docx | 35 | 0.9714 | 0.8362 | 0.6857 |
| pptx | 23 | 1.0000 | 0.8040 | 0.7391 |
| xlsx | 40 | 1.0000 | 0.9244 | 0.8250 |
| scan | 25 | 1.0000 | 0.9680 | 0.9600 |
| pdf | 72 | 1.0000 | 0.9618 | 0.7778 |
| md | 105 | 1.0000 | 0.9202 | 0.7905 |
| html | 35 | 1.0000 | 0.9667 | 0.8571 |

The scan group covers a single document, so its scores give limited evidence about OCR across other scans.

Another run, with the local reranker, took 9,909 ms per MB of input during sync, including conversion and indexing, and 4,628 MB peak resident memory across the process. Both use decimal MB. These measurements describe the machine and run and have no pass threshold.

### Search defaults

The defaults are `bekko-embedding-v1-a25m` for text, no reranker, and rankings [mixed by their scores](concepts.md#how-a-search-ranks), with a factor of 10 on the picture model's match odds. The table compares them with the ones before: `all-MiniLM-L6-v2`, and rankings joined by rank. Each search uses every ranking of the default setup, pictures included. The scores are mean reciprocal ranks, and in brackets the share of questions with a right document first.

The questions are split in two by the document that answers them, and the photo questions by turns. The weights and limits were chosen on one half. These are from the other.

| Library | Questions | Before | Now | Difference, 95% interval |
| --- | --- | --- | --- | ---: |
| 35 files | 159 about a document | 0.540 (36.5%) | 0.876 (80.5%) | 0.336 ± 0.173 |
| 35 files | 75 names, ids, codes, quotes | 0.896 (82.7%) | 0.965 (94.7%) | 0.069 ± 0.061 |
| 422 files | 159 about a document | 0.476 (31.4%) | 0.716 (64.8%) | 0.240 ± 0.110 |
| 422 files | 75 names, ids, codes, quotes | 0.668 (53.3%) | 0.896 (82.7%) | 0.227 ± 0.099 |
| 35 files and 316 images | 159 about a document | 0.461 (26.4%) | 0.827 (74.2%) | 0.367 ± 0.127 |
| 35 files and 316 images | 75 names, ids, codes, quotes | 0.718 (61.3%) | 0.962 (94.7%) | 0.244 ± 0.086 |
| 35 files and 316 images | 30 for a picture | 0.380 (23.3%) | 0.762 (66.7%) | 0.382 ± 0.143 |
| 488 passages, English | 454 | 0.936 (90.7%) | 0.947 (92.3%) | 0.010 ± 0.016 |
| 488 passages, Spanish | 454 | 0.651 (54.8%) | 0.929 (90.3%) | 0.279 ± 0.042 |
| 488 passages, German | 454 | 0.718 (63.7%) | 0.927 (89.6%) | 0.209 ± 0.036 |
| 488 passages, Japanese | 454 | 0.286 (18.7%) | 0.919 (88.1%) | 0.634 ± 0.042 |
| 488 passages, Chinese | 454 | 0.456 (36.3%) | 0.907 (86.8%) | 0.450 ± 0.049 |
| 488 passages, Arabic | 454 | 0.193 (9.0%) | 0.862 (81.1%) | 0.669 ± 0.042 |
| 488 passages, Hindi | 454 | 0.191 (10.1%) | 0.818 (75.6%) | 0.627 ± 0.042 |
| 488 passages, English → German | 454 | 0.482 (38.3%) | 0.883 (83.3%) | 0.400 ± 0.049 |

The 35 files are the 19 above and 16 more spreadsheets. The 422 are those and 387 unrelated ones, all openly licensed. The images are those of the [labelled library](#method), without captions. The passages are those of the [language bench](#language-bench). The files beyond the 19 are not in the repository.

The same rankings alone and mixed, over all the questions, with three text models. The last column is the mix less the better of vectors and keywords.

| Text model, library | Questions | Vectors | Keywords | Mix | Against the better |
| --- | --- | ---: | ---: | ---: | ---: |
| Bekko, 35 files | 156 that quote the text | 0.978 | 0.980 | 0.990 | 0.011 ± 0.017 |
| Bekko, 35 files | 159 in other words | 0.794 | 0.403 | 0.800 | 0.006 ± 0.019 |
| Bekko, 35 files | 144 names, ids, codes | 0.616 | 0.976 | 0.972 | -0.004 ± 0.008 |
| Bekko, 422 files | 156 that quote the text | 0.916 | 0.953 | 0.934 | -0.019 ± 0.038 |
| Bekko, 422 files | 159 in other words | 0.585 | 0.233 | 0.560 | -0.025 ± 0.023 |
| Bekko, 422 files | 144 names, ids, codes | 0.387 | 0.898 | 0.882 | -0.016 ± 0.020 |
| E5 small, 422 files | 156 that quote the text | 0.860 | 0.963 | 0.939 | -0.023 ± 0.038 |
| E5 small, 422 files | 159 in other words | 0.298 | 0.245 | 0.318 | 0.020 ± 0.031 |
| E5 small, 422 files | 144 names, ids, codes | 0.240 | 0.896 | 0.878 | -0.018 ± 0.014 |
| MiniLM L6, 422 files | 156 that quote the text | 0.852 | 0.961 | 0.911 | -0.051 ± 0.047 |
| MiniLM L6, 422 files | 159 in other words | 0.565 | 0.238 | 0.546 | -0.019 ± 0.020 |
| MiniLM L6, 422 files | 144 names, ids, codes | 0.368 | 0.899 | 0.894 | -0.005 ± 0.021 |

- In the seven languages, and for English questions about German passages, the mix scores above both rankings with Bekko and with E5. MiniLM reads English only: in the other languages its mix falls far below keywords alone, Japanese to 0.218 from 0.785.
- The loss on questions in other words, with Bekko on 422 files, comes from the pictures' share. Without the picture ranking the mix scores 0.582, 0.004 ± 0.018 below vectors.
- The document each ranking puts first was among the first ten hits for every question here, about files and about pictures. With Bekko, keeping these places gains a right document in the first ten for 1 of 527 questions on 35 files, and beside the images for 2 of 527 about files and 6 of 60 for a picture, where it also loses 1. On 422 files it gains 2 and loses 2.
- The [media bench](#media-bench)'s 22 clips beside the 35 files, in the default setup: over the 8 questions for a sound the mix scores 0.906, against 0.854 for the sound ranking alone, with the right moment for all 10 clips found. Its first ten hold 0.938 of the right clips, the sound ranking's all.
- On 422 files, the local reranker puts a right document first for 74.7% of 265 questions, against 72.5% without it (9 won, 3 lost), and the right place for 67.9% against 66.0% (15 won, 10 lost).

Changes that were tried, chosen on one half and measured on the other, with Bekko:

| Change | 422 files, 159 about a document | 30 for a picture |
| --- | ---: | ---: |
| None | 0.716 | 0.762 |
| Keyword weight times 1.3 | 0.014 ± 0.013 | -0.034 ± 0.037 |
| Keyword weight times 1.3, picture odds 13 | -0.003 ± 0.013 | -0.034 ± 0.037 |

Neither gains enough to pay for what the picture questions lose, so the defaults stay. Other powers of the keyword weight, and an anchor at the 25th, 50th, 200th or 400th passage instead of the 100th, did no better than the factor of 1.3 on the first half. Picture odds of 30 there took the picture questions from 0.738 to 0.774 and the questions about a document from 0.901 to 0.848.

### Rerankers

```sh
node bench/documents/run.ts --measure --reranker bundled
node bench/documents/run.ts --measure --reranker openrouter/cohere/rerank-5-pro
```

Scores the same questions with a [reranker](models.md#reranking) as `rerankedQuality`, beside `quality` without it. `bundled` selects local MiniLM. Both this script and `bench/documents/rerankers.ts` accept `--reranker gte-reranker-modernbert-base` for [ModernBERT](models.md#modernbert) with the product settings (ten documents, three passages, headings and blending). A hosted one reads its key from its route's own variable, and the report adds the requests, tokens and dollars the route reported. It sends the query and passages of every question to the service and is billed. Add `--allow-retention` where the reranker needs it, and `--context` for how often the returned text answers. A request that fails stops the run.

`reranker-bench.yml`, started by hand, scores every hosted reranker this way, and the local one beside them. Each has a job of its own, so one that fails leaves the others' results. A job first sends two small searches, then runs `--measure` and `--context`, and writes one row to the run's summary and its two reports to an artifact. When a service answers that it gets too many requests, the job waits and asks again; that time is `waitedMs`, not part of the added time. It reads the secrets `AI_GATEWAY_API_KEY`, `OPENROUTER_API_KEY` and `BENCH_CLOUDFLARE_*`; a route without its secret is skipped, and its row says so. The `reranker` input runs one of them alone.

The scores on all 335 questions, on 2026-12-25. The two columns under "in other words" are for the 99 paraphrases among them. The cost is what the route reported, or its tokens at the [listed price](models.md#hosted-rerankers); the gateway's is at Jev's half price through 2026.

| Reranker | MRR | Right document and place first | MRR, in other words | Right document and place first, in other words | First hit's passage answers | First hit's text answers at 8,000 characters | Added ms | Cost of 1,000 searches |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| None, the default | 0.9213 | 79.7% | 0.773 | 53.5% | |  | |  |
| Local (`ms-marco-MiniLM-L-6-v2`) | 0.9084 | 79.4% | 0.722 | 47.5% | 71.3% | 84.2% | 178 | |
| `gateway/typesafe-ai/jev-1.16.0` | 0.9896 | 93.1% | 0.970 | 88.9% | |  | 297 | $0.20 |
| `gateway/voyage/rerank-3` | 0.9796 | 90.7% | 0.946 | 79.8% | 86.3% | 93.7% | 338 | $0.41 |
| `cloudflare/typesafe/jev` | 0.9615 | 88.4% | 0.935 | 81.8% | 83.0% | 91.3% | 266 | $0.42 |
| `cloudflare/typesafe/jev-1.14.0` | 0.9660 | 88.1% | 0.937 | 78.8% | 83.0% | 91.3% | 239 | $0.42 |
| `cloudflare/@cf/baai/bge-reranker-base` | 0.8773 | 77.3% | 0.667 | 46.5% | 71.6% | 80.3% | 497 | $0.07 |

- `cloudflare/@cf/baai/bge-reranker-base` scores below no reranker and below the local one, so it is not among the rerankers with built-in settings.
- The hosted rerankers do not change the [defaults](#search-defaults). They win mostly on questions in other words, which is also where the mix of rankings loses a little on the larger library, but every search then sends passages to a service and is billed. The local one gains nothing here.
- On the 11 searches for one word, the two Jev models on Cloudflare lose: an MRR of 0.864 and 0.773, against 0.955 without a reranker.
- Cloudflare limits how fast an account may send requests to models that its credits pay for. Two Jev runs side by side reached that limit. A search that does keeps its own order, and its result says so.

The rerankers of the `openrouter` route were last scored on 200 of these questions, the literal ones and the paraphrases, with the search and the text index as they were before, where none had an MRR of 0.7037 and 45.5% right document and place first. So these compare with each other, not with the table above:

| Reranker | MRR | Right document and place first |
| --- | --- | --- |
| `openrouter/typesafe/jev-1.16` | 0.9473 | 84.5% |
| `openrouter/mongodb/rerank-3` | 0.9611 | 89.0% |
| `openrouter/mongodb/rerank-3-lite` | 0.9492 | 87.5% |
| `openrouter/cohere/rerank-5-pro` | 0.9556 | 88.0% |
| `openrouter/cohere/rerank-5-fast` | 0.9477 | 85.0% |

### Local rerankers on a larger library

```sh
python3 bench/documents/wikipedia.py library
node bench/documents/rerankers.ts --headings --blend --read 10x3
node bench/documents/rerankers.ts --headings --blend --read 10x3 --wikipedia library
```

Compares the [candidates](../bench/documents/rerankers.json) named with `--reranker`, each reading `--read` documents x passages after a search with the text model `--text`, on the document bench or on a library of 1,095 Wikipedia articles with 623 questions. The library is one part of [Natural Questions](../bench/documents/wikipedia.json) (CC BY-SA 3.0): every article in it, and every question that at least two of its annotators answered. The script needs `pyarrow`. The questions about every second document are for choosing a setting (`choosing`), and the others for reporting it (`reporting`). `--time` measures the time of a search instead.

### Text returned with a hit

```sh
node bench/documents/run.ts --context
```

The bars score which document and place come first. This run scores what a reader gets: whether the returned text holds the answer. Each question in the `*-queries.json` files quotes the words that answer it, and a hit answers when its document is the right one and its text holds every quote, whatever the punctuation and Markdown. The passage is a hit's `text`; the other rows are its [`context`](concepts.md#context) at each limit.

The questions are split in two by the answer's document. The limit was chosen on one half, of 103 questions, and the other 97 check it. Characters are the mean the first hit returned.

| Returned text | Choosing: first hit | First three | Characters | Checking: first hit | First three | Characters |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Passage | 49.5% | 53.4% | 719 | 47.4% | 53.6% | 629 |
| Context of 2,000 | 58.3% | 68.9% | 1,607 | 59.8% | 70.1% | 1,490 |
| Context of 4,000 | 70.9% | 82.5% | 3,312 | 66.0% | 79.4% | 3,093 |
| Context of 8,000 | 71.8% | 85.4% | 5,548 | 68.0% | 82.5% | 5,444 |

An MCP `find` returns up to 8,000 characters, which puts answers first. 4,000 comes close at under 60% of the text.

Context is drawn from five passages because that beats widening one. With GroveConvert 1.5.0, the best passage alone, widened to its page or section within 8,000 characters, answered 64.1% and 57.7% with the first hit, in about 3,000 characters.

Longer passages did not help. With GroveConvert 1.5.0, `nomic-embed-text-v1.5`, whose window is 8,192 tokens, and a context of 8,000 characters:

| Passages embedded | Choosing: first hit | First three | Checking: first hit | First three |
| --- | ---: | ---: | ---: | ---: |
| Up to 256 tokens, with title and headings | 70.9% | 81.6% | 70.1% | 84.5% |
| Up to 400 tokens, with title and headings | 67.0% | 79.6% | 62.9% | 79.4% |
| Up to 600 tokens, with title and headings | 67.0% | 78.6% | 60.8% | 79.4% |
| Up to 1,000 characters, with title and headings | 71.8% | 80.6% | 66.0% | 82.5% |
| Up to 2,000 characters, with title and headings | 68.0% | 77.7% | 64.9% | 81.4% |
| Up to 2,000 characters, alone | 64.1% | 72.8% | 64.9% | 77.3% |

Hosted models, whose tokenizer is not at hand, get up to 1,000 characters with title and headings.

### Compare text models

After setup, run `node bench/documents/compare.ts`. It uses the installed SigLIP2 and CLAP models and downloads any missing [pinned candidates and cross-encoder](../bench/documents/candidates.json). Each candidate gets a fresh index of the same files. The comparison reports the quality of a search without reranking and with `ms-marco-MiniLM-L-6-v2`.

The scores below are mean reciprocal ranks without a reranker and without the picture ranking. The time is for indexing one passage on one processor of a GitHub runner, storing included.

| Text encoder | Bytes | ms a passage | English documents, 200 questions | English passages | Japanese passages |
| --- | ---: | ---: | ---: | ---: | ---: |
| `bekko-embedding-v1-a25m` | 233,712,076 | 481 | 0.879 | 0.949 | 0.930 |
| `multilingual-e5-small` | 135,392,016 | 420 | 0.770 | 0.951 | 0.907 |
| `all-MiniLM-L6-v2` | 23,685,047 | 378 | 0.890 | 0.937 | 0.167 |

The passages are those of the [language bench](#language-bench). Bekko is the default: it scores within the margin of error of MiniLM on the English documents (-0.011 ± 0.025), and finds the other languages that MiniLM misses. For a smaller model for English alone, serve one from a [local model server](hosted.md#local-model-servers).

### Score a hosted embedder

`node bench/documents/hosted.ts <route>/<vendor>/<model> --embedder-key-env <NAME>` scores a hosted embedder on the same files and questions, and reports the tokens and dollars the service says it used. It is billed to the key in that variable. `--embedder-dimension` and `--allow-retention` work as on the CLI. `--once` sends one request with two short texts and scores nothing. `node bench/documents/hosted.ts local` scores the default text encoder in the same way, for comparison. Nothing is reranked: the local reranker does not run beside a hosted embedder.

| Text encoder | Vectors alone: MRR | Right document and place first | With full text (default): MRR | Right document and place first | Tokens | Cost |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| `all-MiniLM-L6-v2`, local | 0.8728 | 65.0% | 0.8080 | 61.5% | |  |
| `openrouter/openai/text-embedding-3-small`, 1536 | 0.9372 | 77.0% | 0.8556 | 65.5% | 58,449 | $0.0012 |
| `openrouter/openai/text-embedding-3-large`, 3072 | 0.9548 | 83.0% | 0.8523 | 67.5% | 58,449 | $0.0076 |

Run at `4b5d85c` on December 23, 2026, with zero data retention. The tokens and cost cover the 19 documents and each question three times, as OpenRouter reported them. For all three encoders, a search by vectors alone (`mode: "vector"`) ranked these questions better than the default search, which then joined them with full text by rank. [Search defaults](#search-defaults) has scores for the mix that replaced it. With the local reranker, MiniLM reaches 0.8147 and 64.0%.

### Compare a local text endpoint on the fixture

After setup, start an [OpenAI-compatible local embedding server](hosted.md) and use its base URL and model name. The comparison builds two fresh indexes of the same two Markdown files, first with the installed default model and then with the endpoint. Both runs use only the selected text encoder and omit reranking. Each prints one JSON report with scores under `byMode`.

```sh
node bench/documents/compare.ts --fixture --text-url http://127.0.0.1:11434/v1 --text-model multilingual-e5-small
```

At `1308266` on Linux with Node 26.15.0, the endpoint ran on CPU and returned 384-dimensional vectors. A temporary Node HTTP server served the [pinned multilingual E5 model](../bench/documents/candidates.json) on loopback. To match its configuration, load that candidate with [`loadTextModel`](../src/text-model.ts) and pass the input strings from each `POST /v1/embeddings` to `embedTexts` unchanged, without query or passage prefixes.

| Text encoder | Route | Quantized ONNX bytes | Vector recall@10 | Vector MRR | Vector anchor accuracy |
| --- | --- | ---: | ---: | ---: | ---: |
| `multilingual-e5-small` | Endpoint | 118,308,185 | 1.00 | 1.00 | 1.00 |

Hybrid and keyword search also returned the answering section first for both literal queries. With only two documents, both fit inside the top ten. The fixture checks that the endpoint works end to end, but cannot show which model is better.

## Language bench

Measures searches in English, Spanish, German, Japanese, Chinese, Arabic and Hindi. [Models](models.md#languages-other-than-english) says which settings to use for each.

```sh
node bench/languages/run.ts --fixture
node bench/languages/run.ts
node bench/languages/run.ts --model multilingual-e5-small
```

The fixture runs offline. The other runs download the pinned files and models, checking each SHA-256. `--json <path>` also writes every score to a file.

For a short run on one language, name it and take a part of its questions. `--reranker none` leaves reranking out, and `--reranker <file>` takes another reranker: a module whose default export is given the models folder and returns the reranker.

```sh
node bench/languages/run.ts --language ja --questions 200
node bench/languages/run.ts --language ja --language zh --questions 200 --reranker ./my-reranker.ts
```

### Passages and questions

The set is [Belebele](https://huggingface.co/datasets/facebook/belebele) by Bandarkar et al., Meta AI, licensed CC BY-SA 4.0. People wrote its questions in English about short passages from Wikinews, Wikibooks and Wikivoyage, and people translated both. [set.json](../bench/languages/set.json) pins the revision and each file. The files name the page each passage comes from. No text is kept in the repository.

Each language has the same 488 passages and the same 900 questions, and each question has one right passage. A difference between two languages is therefore not a difference between their questions. The passages are short, so the scores compare languages and settings. They don't predict the score of a library of long documents.

Scores are the mean reciprocal rank (MRR) of the right passage in the first ten hits, with the 95% confidence interval. Questions about one passage tend to succeed or fail together, so the interval is taken between passages.

### Scores of the default model

With `bekko-embedding-v1-a25m` and no reranker. The last row asks English questions about German documents.

| Questions and documents | Keyword | Vector | Both |
| --- | ---: | ---: | ---: |
| English | 0.912 ± 0.018 | 0.931 ± 0.016 | 0.949 ± 0.014 |
| Spanish | 0.832 ± 0.025 | 0.908 ± 0.018 | 0.929 ± 0.016 |
| German | 0.817 ± 0.026 | 0.912 ± 0.018 | 0.932 ± 0.016 |
| Japanese | 0.791 ± 0.026 | 0.921 ± 0.017 | 0.930 ± 0.015 |
| Chinese | 0.880 ± 0.022 | 0.906 ± 0.018 | 0.924 ± 0.016 |
| Arabic | 0.721 ± 0.030 | 0.865 ± 0.022 | 0.881 ± 0.021 |
| Hindi | 0.691 ± 0.031 | 0.823 ± 0.025 | 0.842 ± 0.024 |
| English → German | 0.386 ± 0.037 | 0.894 ± 0.019 | 0.898 ± 0.019 |

- Both together score highest in every row.
- Arabic and Hindi score 0.07 and 0.11 below English. The other four are at most 0.03 below.
- Keywords find only what two languages write alike, such as names and numbers. The vectors find the rest.
- The local reranker reads English only. After `multilingual-e5-small` it raised English from 0.95 to 0.97 and lowered the other six, Japanese from 0.90 to 0.39.

These are from GitHub's hosted runners, on CPU with Node 26.15.0.

The [bars](../bench/languages/bars.json) are these scores less their intervals. A run of the default model with every language and question exits 1 when one is missed. Other runs have no bars.

### Qwen on Cloudflare

`language-bench.yml`, started by hand, runs the same bench. Its `cloudflare/qwen/qwen3-embedding-0.6b` choice makes about 9,700 calls to Workers AI for some 800,000 tokens, about $0.01. It reads the secrets `BENCH_CLOUDFLARE_API_TOKEN`, `BENCH_CLOUDFLARE_ACCOUNT_ID` and `BENCH_CLOUDFLARE_GATEWAY_ID`. A text is sent once in a run, however many searches use it.

The mean reciprocal rank, without a reranker, at commit `27bd021`:

| Questions and documents | Keyword | Vector | Both |
| --- | ---: | ---: | ---: |
| English | 0.913 ± 0.018 | 0.933 ± 0.016 | 0.951 ± 0.013 |
| Spanish | 0.835 ± 0.025 | 0.900 ± 0.019 | 0.910 ± 0.018 |
| German | 0.817 ± 0.026 | 0.892 ± 0.019 | 0.894 ± 0.020 |
| Japanese | 0.791 ± 0.026 | 0.875 ± 0.021 | 0.896 ± 0.019 |
| Chinese | 0.880 ± 0.022 | 0.906 ± 0.018 | 0.925 ± 0.017 |
| Arabic | 0.720 ± 0.030 | 0.842 ± 0.023 | 0.826 ± 0.025 |
| Hindi | 0.691 ± 0.031 | 0.796 ± 0.026 | 0.797 ± 0.027 |
| Spanish → English | 0.341 ± 0.037 | 0.890 ± 0.020 | 0.815 ± 0.023 |
| German → English | 0.367 ± 0.038 | 0.888 ± 0.020 | 0.846 ± 0.022 |
| Japanese → English | 0.064 ± 0.019 | 0.833 ± 0.024 | 0.824 ± 0.025 |
| Chinese → English | 0.065 ± 0.020 | 0.888 ± 0.020 | 0.887 ± 0.020 |
| Arabic → English | 0.040 ± 0.016 | 0.787 ± 0.026 | 0.788 ± 0.026 |
| Hindi → English | 0.031 ± 0.013 | 0.758 ± 0.028 | 0.760 ± 0.028 |
| English → Spanish | 0.357 ± 0.037 | 0.897 ± 0.019 | 0.766 ± 0.026 |
| English → German | 0.386 ± 0.037 | 0.906 ± 0.018 | 0.750 ± 0.026 |
| English → Japanese | 0.066 ± 0.020 | 0.891 ± 0.019 | 0.836 ± 0.021 |
| English → Chinese | 0.149 ± 0.028 | 0.891 ± 0.020 | 0.824 ± 0.023 |
| English → Arabic | 0.045 ± 0.017 | 0.851 ± 0.023 | 0.800 ± 0.024 |
| English → Hindi | 0.049 ± 0.017 | 0.864 ± 0.021 | 0.822 ± 0.022 |

Within one language its vectors score about the same as the default local model's.

## Media bench

The media bench measures GroveIndex search on sounds, speech and short videos. Each clip has a kind: `sound`, `speech` or `video`. It lives in `bench/media/`.

### Set

The set holds 22 clips, all CC0 or CC BY, about 106 MB in all:

- 10 sounds, found through Openverse's Wikimedia Commons source;
- 6 speech clips, all spoken in English, and 6 short videos, found through the Commons API.

It also holds 25 written queries, all in English: 8 sound, 8 speech and 9 video.

The bench reads the set from `bench/media/manifest.json`, format `groveindex-media-bench/1`, which holds the clips and the written queries. `bench/media/manifest.ts` checks it and refuses any other licence. `bench/media/ATTRIBUTION.md` credits each clip.

`bench/media/sources.json` holds the picks (an Openverse id or a Commons file title per clip) and the written queries. `node bench/media/build-manifest.ts` resolves each pick, refuses any licence other than CC0 or CC BY, downloads each file to pin its sha256 and byte count, and writes `bench/media/manifest.json` and `bench/media/ATTRIBUTION.md`. The manifest is never edited by hand. The flags `--sources`, `--manifest`, `--attribution` and `--clips` change the files it reads and writes. `node bench/media/build-manifest.ts --find <sound|speech|video> <words>` lists candidates.

- Each clip has its kind, url, sha256, byte count, duration, licence, creator, title and landing page.
- Clips are fetched on demand into `bench/.cache/media/`, each checked against its byte count and sha256, and never committed.
- Each written query names a kind. It judges each relevant clip with the moment, in the clip's own timeline, that a hit should land on.
- Speech moments are the cue spans of the clip's English subtitles on Commons.
- Video moments are the spans where the described thing is seen in frames sampled from the video.
- Sound moments span the whole clip.

### Method

Each run syncs the clip folder with `syncSource` into `openIndex({ backend: "local" })` on its default LanceDB store in a temporary folder. Image frames go through SigLIP2, sound through CLAP and speech through the speech model. Every query is answered with `Index.find`, limit 10, over the whole set.

Each run also prints, and writes in its JSON under `speech`, the transcription seconds per audio minute, the peak resident memory (`maxRSS`), and the transcript segments emitted on the `sound` clips (and per kind).

Measures, per kind:

- **recall@10**: judged clips in the top 10, over judged clips.
- **Mean reciprocal rank**: the mean over queries of 1 over the rank of the first judged clip.
- **Moment accuracy**: the share of judged clips found in the top 10 whose hit anchor overlaps the judged moment. A hit without an anchor misses.

Run it:

```sh
node bench/media/run.ts --embedder siglip2 --models <dir>
```

Options:

- `--fixture`: the scripted offline run, below.
- `--manifest <path>`: the manifest to read.
- `--clips <dir>`: the folder the clips are fetched into.
- `--bars <path>`: the file the bar slots are read from, `docs/bench.md` by default.
- `--embedder scripted|siglip2`: the image embedder.
- `--models <dir>`: where the models are installed.
- `--clap htsat-unfused`: the CLAP variant.
- `--clap-dtype fp32|q8`: the precision of the CLAP audio model.
- `--speech cohere-transcribe-2.0-nano|parakeet-tdt-0.6b-v3|whisper-large-v3-turbo`: the speech model.
- `--scene-threshold <n>`: the scene threshold for video frames.
- `--json <path>`: writes the report as JSON.

It exits 1 when a set bar is missed.

```sh
node bench/media/run.ts --fixture
```

This runs offline with a scripted embedder, a scripted audio embedder, a scripted transcriber and a stand-in FFmpeg.

### Media bars

The slots are the `media-*` rows of the Bars table above, read by `bench/bars.ts`. A slot reading `not set` is reported as "no bar set" and neither passes nor fails.

All nine media bars were set from one run of the hand-run workflow `.github/workflows/media-bench.yml` (Actions → Media bench → Run workflow) with CLAP htsat-unfused at fp32, scene threshold 0.4 and the speech model `whisper-large-v3-turbo`. Each bar follows the rule above the Bars table: the measured value minus two standard errors, rounded down to 0.05. Recall@10 and mean reciprocal rank take the standard error of the per-query values (sample standard deviation over the square root of the query count). Moment accuracy takes the binomial standard error over the judged clips found, the square root of p(1 − p)/n. Where every query or clip succeeded, the standard error is zero, so the bar is instead the score with one miss (7 of 8, 8 of 9, 10 of 11), rounded down to 0.05.

The bars hold for `parakeet-tdt-0.6b-v3`, too. Both models, with the code of `5eb363d` and the same CLAP and scene threshold:

| Id | Count | Parakeet | Whisper | Bar |
| --- | --- | --- | --- | --- |
| `media-sound-recall10` | 8 queries | 1.000 | 1.000 | 0.85 |
| `media-sound-mrr` | 8 queries | 0.830 | 0.726 | 0.55 |
| `media-sound-moment` | 11 clips | 0.909 | 0.909 | 0.90 |
| `media-speech-recall10` | 8 queries | 1.000 | 1.000 | 0.85 |
| `media-speech-mrr` | 8 queries | 0.813 | 0.750 | 0.50 |
| `media-speech-moment` | 8 clips | 1.000 | 1.000 | 0.85 |
| `media-video-recall10` | 9 queries | 1.000 | 1.000 | 0.85 |
| `media-video-mrr` | 9 queries | 0.907 | 0.944 | 0.80 |
| `media-video-moment` | 9 clips | 0.667 | 0.889 | 0.65 |

With so few queries and clips, one more miss moves a score by about 0.1. Whisper lands on the right moment in two more of the nine video clips. In the runs of the matrix, on GitHub's hosted runners, Parakeet transcribed a minute of audio in 1.2 to 3.5 s with a peak of 4.4 GB of memory for the whole bench, and Whisper in 35 to 71 s with 9.0 GB.

The workflow's matrix runs CLAP htsat-unfused at fp32 and q8 and scene thresholds 0.3, 0.4 and 0.5, each held to these bars.

## Workers AI through Cloudflare AI Gateway

Both benches keep their local run and add a hosted comparison only with `--cloudflare`. Search combines Qwen3 Embedding 0.6B card-text vectors with full text for `words-shipped-p5`. The media run uses EmbeddingGemma 2 in place of both SigLIP2 and CLAP, keeping the local transcriber. The video scores cover retrieval using extracted views, including frames. The bench sends no whole video to Workers AI.

Run the checks offline without credentials:

```sh
node bench/run.ts --fixture --pad 100 --cloudflare replay
node bench/media/run.ts --fixture --cloudflare replay
```

**Synthetic fixture results.** Replay without a recording returns the same vector for every Cloudflare request. Local models are scripted. The media fixture uses six solid-colour PNGs in place of video frames. These scores check indexing, ranking and bar comparisons. Live model quality is unmeasured. Search scored 0.958 over six queries against a minimum P@5 of 0.65. Media exits 1 because both sound and speech miss the moment bar and video misses the MRR and moment bars.

| EmbeddingGemma 2 fixture | Recall@10 / minimum | MRR / minimum | Moment / minimum |
| --- | --- | --- | --- |
| Sound | 1.000 / 0.85 | 1.000 / 0.55 | 0.667 / 0.90 |
| Speech | 1.000 / 0.85 | 0.833 / 0.50 | 0.667 / 0.85 |
| Video | 1.000 / 0.85 | 0.792 / 0.80 | 0.250 / 0.65 |

For a paid run on the labelled sets, set `CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_GATEWAY_ID` and `CLOUDFLARE_API_TOKEN` as in [Hosted embedders](hosted.md#cloudflare-workers-ai). These commands send benchmark inputs and queries to Workers AI and save hashes and vectors locally. Use new paths and protect the recordings as index data. Omit `--cloudflare-recording` and its path to run without saving. To repeat the comparisons from saved vectors, change `live` to `replay` with the same inputs and recording paths. A missing request fails replay.

```sh
node bench/judge-relevance.ts --pool --embedder siglip2 --models <dir> --cloudflare live --cloudflare-recording search-vectors.json
node bench/judge-relevance.ts --provider gateway --max-calls 2000
node bench/run.ts --embedder siglip2 --models <dir> --cloudflare replay --cloudflare-recording search-vectors.json
node bench/media/run.ts --embedder siglip2 --models <dir> --cloudflare live --cloudflare-recording media-vectors.json
```

Pool after writing the card texts. The first command unions the top ten Qwen results for each written query with the local rankings and records the Qwen embedder and revision alongside them. It keeps existing judgements for candidates still in the pool. The second command uses the separate judge credentials described above. Repeat it until all candidates have judgements. The search run reuses the recording so it does not pay twice. To measure fresh live responses, use `--cloudflare live` with a new recording path on the search run. If a top-five result lacks a judgement, pool again using that recording in replay mode and judge the new candidates. Both rows use the same retained queries. `queryRequests` counts requests for those queries alone.

## Store

The bench indexes into GroveIndex's LanceDB store (`LanceStore`). It is LanceDB 0.42.1 with its `apache-arrow` peer pinned exactly (see `package.json`). It is the store callers get from `openIndex` by default. Nothing in the bench uses another store.

### Vector index

From 10,000 vectors a space is searched through a [vector index](concepts.md#lancedb-indexes). The index is LanceDB's `IVF_RQ` with cosine distance and LanceDB's own settings: 5 bits for each number of a vector, in groups of about 4,096. A search reads every group (`searchEffort` 1), takes three times the rows it asks for (`refineFactor` 3) and at least 100, and compares those again by their whole vectors, which gives each row its true score. No filter changes this. The searches for 10 rows below were measured with 30 rows compared again.

These settings were measured on 2026-12-24 against comparing every vector, on 850,000 texts that people wrote about photos: the COCO 2017 captions, pairs of them, and Localized Narratives, embedded with `all-MiniLM-L6-v2` (384 numbers each). The 400 questions are other people's captions of the same photos. The table is a plain LanceDB table in a folder on a local disk with 207 groups, on a machine shared with other work, with 4 threads for each library. `IVF_FLAT`, which keeps whole vectors, is what the index was before.

| Index | Size on disk | Memory of the process | Build |
| --- | ---: | ---: | ---: |
| `IVF_RQ` | 215 MB | 0.5 GB | 15.9 s |
| `IVF_FLAT` | 1,249 MB | 1.65 GB | 15.0 s |

Without a filter, by the rows asked for. The share is of the rows that comparing every vector returns, and the time is the median. A default search asks the store for 100 rows.

| Rows asked for | `IVF_RQ` | `IVF_FLAT`, every group | `IVF_FLAT`, `searchEffort` 0.9 |
| ---: | --- | --- | --- |
| 10 | 100%, 11 ms | 100%, 55 ms | 99.90%, 37 ms |
| 100 | 100%, 28 ms | 100%, 54 ms | 99.92%, 38 ms |
| 500 | 100%, 82 ms | 100%, 61 ms | 99.94%, 50 ms |
| 2,000 | 197 ms | 62 ms | 58 ms |
| 10,000 | 814 ms | 76 ms | 70 ms |

The second look reads whole vectors from the table's files, which `IVF_FLAT` holds in memory, so a search that asks for more than about 300 rows is slower than it was. A search asks for that many when it pages far into its results, or when long documents fill the first rows with their own passages. Without the second look (factor 1) a search found 97.6% to 98.3% of the same rows, and its scores were the index's estimates.

Reading only the nearest groups does not pay with this index: at `searchEffort` 0.9 a search for 10 rows took as long, and lost a fifth of the matches of a filter whose rows lie together.

With a filter, 10 rows asked for.

| Filter | Rows kept | `IVF_RQ` | `IVF_FLAT`, every group | `IVF_FLAT`, `searchEffort` 0.9 |
| --- | ---: | --- | --- | --- |
| Random half | 425,000 | 100%, 44 ms | 100%, 95 ms | 99.95%, 131 ms |
| One kind of text, lying together | 591,871 | 100%, 40 ms | 100%, 72 ms | 99.95%, 66 ms |
| One collection of five | 510,000 | 100%, 20 ms | 100%, 69 ms | 99.95%, 35 ms |
| Random tenth | 85,000 | 100%, 36 ms | 100%, 22 ms | 99.7%, 35 ms |
| A kind of 1% | 9,915 | 100%, 11 ms | 100%, 11 ms | 99.8%, 7 ms |
| One topic, lying together | 18,528 | 100%, 33 ms | 100%, 32 ms | 80.3%, 28 ms |
| Random thousandth | 850 | 100%, 33 ms | 100%, 31 ms | 99.1%, 25 ms |

A topic is the texts with one word in them. A search that asked for 2,000 rows of a filter that keeps 850 got all 850, each with its distance.

Rows that are almost equally near can change places. With 30 near copies of each of 1,000 texts added to 100,000 (cosine about 0.99 to the original), a search returned 100% of the same first 10, in 19 ms at 100 rows.

Image vectors, where a text question lies outside the images' own cloud and its best scores are low and close together: the first 300,000 image vectors of LAION-400M (CLIP ViT-B/32, 512 numbers), asked with the text vectors and the image vectors of 400 further rows of that set. The true tenth score of a text question was 0.31 on average and the hundredth 0.28. A topic is the 3,000 images whose own texts are nearest one text.

| Question | Filter | Rows kept | 10 rows asked for | 100 rows asked for |
| --- | --- | ---: | --- | --- |
| Text | None | 300,000 | 99.85%, 10 ms | 99.97%, 30 ms |
| Text | One topic, lying together | 3,000 | 100%, 20 ms | 100%, 36 ms |
| Text | Random 1% | 3,000 | 100%, 21 ms | 100%, 39 ms |
| Image | None | 300,000 | 100%, 7 ms | 100%, 28 ms |
| Image | One topic, lying together | 3,000 | 100%, 17 ms | 100%, 41 ms |
| Image | Random 1% | 3,000 | 100%, 19 ms | 100%, 39 ms |

Of the 400 text questions for 10 rows, 5 got another row in place of one, and the worst of those scored 0.0016 lower than the one it stood in for. The built-in image model (`siglip2-base`, 768 numbers) scores a text against an image lower still, a true tenth of 0.12: on 4,700 COCO val2017 photos asked with 300 captions and 300 further photos, a text question got at least 99.9% of the same first 10 and 99.98% of the first 100, and an image question 100%, with a filter that keeps a tenth lying together and without one.

Other text vectors, 100,000 texts each: `bge-base-en-v1.5` (768 numbers) and a model of 1,024 numbers returned 99.95% to 100% without a filter and with each of seven filters.

Through `LanceStore`, after each of eleven rounds of change on 20,000 to 34,700 rows (new rows outside the index, rows written again, removals, three tidies, an erased removal, 40 small saves), 80 searches returned the same first 10 as comparing every vector, with the true scores and no removed row.

With the process and its file cache held to 500 MB, less than the 1.3 GB of vectors, a search for 10 rows took 10.7 ms (95th percentile 12.5 ms) and one for 100 rows 30 ms (40 ms), on this machine's disk.

At 4,000,000 made-up vectors of 384 numbers: 42 ms for 10 rows, 75 ms for 100 and 201 ms with a filter that keeps a random half. The index was 1.0 GB, the process held 1.2 GB, and the build took 74 s.

A tidy that takes 10,000 new rows into the index took 6.1 s, and 6.4 s with `IVF_FLAT`. Below 10,000 vectors comparing each is as fast: at 5,000 it took 5.1 ms against 8.8 ms through an index, at 10,000 10.5 against 8.0 ms, and at 20,000 22 against 10 ms.

### Commits to a folder

A folder store forces every commit to the disk before it returns, as [what saved means](concepts.md#what-saved-means) describes. In four runs on 2026-12-23, each with 100 commits of one row of 768 numbers, the median was 21 to 57 ms. It was 8 to 13 ms when LanceDB left the writing to the system, as it does by default.

A `put` of one short document into an index of 300 makes about 12 commits and updates the indexes, with some 240 sync calls in all. Its median rose from 0.56 to 1.9 seconds, and that of a `put` of 60 documents from 0.9 to 2.3 seconds, so send documents together. Searches took the same time.

The machine was busy with other work, which slows every sync call. A disk that is slower to sync costs more, and a faster one less. To measure yours, set `TMPDIR` to a folder on it and run `node scripts/measure-commit.ts` from the repository root.

### Patches of declared fields

A patch embeds nothing, and writes the rows of its documents again with their vectors. Measured on 2026-12-25 in a folder of 10,000 documents of three passages (768 numbers per vector) on a local disk, on a machine with 4 processors. A field of 1% of the documents was changed each minute, in ten patches of 10 documents a minute, for six minutes. `Visible` counts from the start of the patch to the end of the first search with a filter on the new value that found all of them.

| 60 patches | Median | 95% within | Longest |
| --- | ---: | ---: | ---: |
| Answered | 137 ms | 180 ms | 226 ms |
| Visible | 165 ms | 217 ms | 262 ms |

To measure yours, set `TMPDIR` to a folder on the disk and run `node scripts/measure-patches.ts 10000 6` from the repository root, with the number of documents and of minutes. The vectors are made from a hash of the words, as a patch embeds nothing. A deployed server is timed the same way, under "While fields change" [below](#cloudflare-container).

On 2026-12-24 a patch of 10 documents wrote 201 KB of new files (median). In a run of 340 patches it was 230 KB each (mean), and the upkeep after them, which took their rows into the indexes, wrote 262 MB, about 770 KB more for each patch.

LanceDB 0.42.1 cannot write one field of a few rows alone. It either writes the whole rows again, with their vectors, or leaves the vectors out and writes the changed column again for every row of each fragment the patch touches. A patch writes whole rows, since the column alone is not cheaper in general: its cost grows with the values of documents that did not change. Measured with LanceDB alone, on tables without vectors and with the fragment size of a folder's upkeep, for a patch of 10 documents spread over the library (median of 11):

| Documents | Few distinct values | A different text of 40 characters in each document |
| ---: | ---: | ---: |
| 10,000 | 17 KB | 488 KB |
| 100,000 | 50 KB | 1,420 KB |
| 1,000,000 | 56 KB | 1,666 KB |

## Cloudflare container

`.github/workflows/container-bench.yml` measures the [Cloudflare template](deploy.md#on-cloudflare) on Cloudflare, with the server and the bucket in western North America. It stops when the bucket is not in the region it asks for the server in. The caller's Worker is [placed](https://developers.cloudflare.com/workers/configuration/placement/) beside them, and the rows name where it ran. `.github/workflows/candidate.yml` starts every run of it that a release needs, side by side, each on its own server and its own copy of the index: a push to the branch `candidate` starts them, and one to `candidate-short` the same with fewer searches and kills and ten minutes of mixed work. Only its runs with the slim image, `docs-10000-slim` and `mixed-work-slim`, need AI Gateway. Without credits they fail and say so, and "Re-run failed jobs" runs them alone.

- **Collection.** The [corpus](#corpus) below, 100,000 documents of it unless `documents` says otherwise. `node bench/container/build.ts` builds it once in a folder, publishes its copy to the bucket and keeps it for later runs. Each run deploys its server on a copy of that, which it removes.
- **Spaces.** The full image loads SigLIP 2 (768 numbers), Bekko (384) and CLAP (512), and embeds the queries itself, with no hosted service. The slim image runs as `cloudflare/baai/bge-base-en-v1.5` (768): Cloudflare embeds the documents, and [the image's copy of the model](hosted.md#words-embedded-on-the-server) the words of a search. The run first compares the vectors of both copies for the same texts, and stops when they differ (`node bench/container/same-model.ts`).
- **Warm searches.** A Worker beside the server runs 200 searches, 4 at a time, through the [client](library.md), each with its own [signed token](access.md#signed-tokens), and times each from the call to the answer. The run takes one container size (`size`, `standard-4` by default) or, with `every`, each size that can hold the image, from the smallest up. Each runs words, then one image `like`. The interactive ceiling is a p95 of 1,000 ms for both. The run names the smallest size within it, or says how far each size is from it. It says the same for words and for the picture alone. For words it also names the smallest size with a p95 of 500 ms, which is the aim, among the sizes measured. The slim image takes no picture in a search, so words alone count there. A server that never gets ready has a row that names it, and the run goes on with the next one. A run fails at its end, once every image had its turn, when a server it needs got ready at no size.
- **Where the time goes.** 20 more searches of each kind run 4 at a time and 20 one at a time, and the server's [metrics](operations.md#metrics) before and after give the mean for one: each model that embeds it, each stage, the whole time in the server and the processor time of its process. `Waiting` is what a search among four takes longer in the server than one alone. The rest of the caller's time is the way to the server and back. Models and stages can overlap, so they don't add up.
- **Flat.** The same searches, by words and with a picture, by a server of the same size with `GROVEINDEX_EXACT_VECTORS` set to `true`: it compares every vector in place of using its [vector indexes](#vector-index). It answers 40 of each, as each reads every vector. Its requests to the bucket and its memory are reported as those of the warm searches are.
- **Finds the nearest.** Searches by vector alone, without a filter, with filters, and with a token whose own filter limits it, are compared with every vector in the published copy (`bench/container/quality.ts`). On the full image that is done for the texts in Bekko's space, for the pictures and frames in SigLIP 2's and for the sounds in CLAP's. Each kind must find 95% of the ten nearest documents.
- **Requests to the bucket.** The server searches its own disk. The run counts what the server asks of the bucket for each warm search by kind, such as `ListObjectsV2`, `HeadObject` and `GetObject` ([`groveindex_copy_requests_total`](operations.md#metrics)), beside what it asks in the same time without a search. The count begins once the first 20 searches have filled the caches, or the first 4 where every vector is compared. The table names the image and which of the two servers a row is of. It gives the server's memory right after them too.
- **After a kill.** The server's process is killed once after the searches, and starts again on an empty disk. The run times the first search and the first save that are answered, and then lists the bucket for five minutes: the new server must not write the index again.
- **Cold and after `warm`.** The server's container never sleeps, so a cold start is one after its process has stopped. The run stops it ten times, and each start has an empty disk. Five times the first request is a search by words, timed from the stop to its answer: the container starts, the index is downloaded and opened, and the models load. Five times it is `warm`: the run times how long it takes until `warm` has returned and `/readyz` answers 200, and then the search after it. The median and the worst of each stand beside the warm search. This is done on the smallest size that runs the image and on the one that the interactive ceiling names.
- **Lookups.** A `get` by id, a ranking of 25 named documents, `like` by id, address and hash, a filtered `list`, and searches by words among 1% and 10% of the documents (`bench/container/lookups.ts`). Each is timed 4 at a time and one at a time, and its answers are checked against what was asked. At the end a server of the second collection, on the same index, is searched by words too.
- **What the indexes save and cost.** On a download of the published copy, on the workflow's machine and with LanceDB alone (`bench/container/indexes.ts`): lookups of the rows of one document by `key`, `id`, `uri` and `sha256`, of sources by collection and path, and of cached vectors by embedder and hash, with the B-trees and without them. Then searches of each space through its [vector index](#vector-index) and by comparing every vector, and the time and the memory at most of building that index again in a process of its own.
- **While documents are added.** The same searches by words, with other words, while notes are put one after the other. Each put is timed to its answer, and to the first search that finds the note. The searches go on until at least 40 notes are in. The first put, which comes after a pause, is a number of its own. The longest search and the longest put are given beside the 95%. So are the longest commit of the documents table in one of the puts and the longest wait for the copy in the bucket, both from the server's own [`Server-Timing`](operations.md#logs). No lease has to outlast a commit: a server that writes the index shows that it lives [apart from its commits](operations.md#two-servers-one-that-takes-over). The log of the run has the ten slowest puts, after any that failed, each with the server's log lines of the [upkeeps and slow publishes](operations.md#what-ran-beside-a-slow-save) that ran beside it.
- **While files grow.** Notes are put one after the other, which adds data files that the upkeep merges. After every fifth the run asks the server how many files the documents table has and times ten searches.
- **While fields change.** A field of 1% of the documents is changed each minute, in ten patches a minute, for ten minutes. Each patch is timed to its answer, and to the first search with a filter that finds all of it. One that gets `unavailable` is sent again, and its time goes on. The log lists up to ten patches, failures first and then the slowest, with the [work that overlapped each one](operations.md#what-ran-beside-a-slow-save). For each piece of upkeep it gives the kind, table, column when applicable and duration. Meanwhile the run asks the server every five seconds for its disk, and gives the most that was used, and the most the index folder took as a multiple of the index in the bucket. `change_minutes` makes it longer. Set it to 25 to watch disk use over 25 minutes of patches. Upkeep moves at most 8,192 live rows of the documents table per step, and the files it replaces can stay on disk across several steps.

`measure` takes the names of the parts to run, `flat`, `searches`, `quality` (finds the nearest), `indexes`, `lookups`, `starts` (after a kill, cold and after `warm`) and `writes` (the last three), or `all`. They run in that order at each size. `quality` and `indexes` are measured once, with the first server that gets ready with its indexes, and `indexes` also when none does. The report is written after each part and each server that never got ready, so a run that is stopped keeps what it has measured.

**Larger collections.** `documents` takes any number. A collection keeps room in each row for a vector of every space, so 1,000,000 documents take about 50 GB, more than Cloudflare's largest container has. For those, `server: runner` runs the server's image in Docker on the machine of the workflow, with the processors and memory of `size` and that machine's disk, and `runner` names a machine with a larger one. It needs about three times the index: the server's folder, room to merge its files, and the copy that searches are compared with. `build_only` builds a collection and ends, so the measuring run that follows has all of its hours. `size` also takes numbers, as in `8/24576/40000` for processors, MiB of memory and MB of disk.

Five more runs of the workflow check a deployed server in place of its speed, on an index of their own that they remove. `proof`, `soak_minutes` and `load` use the first image that `images` names, `awake_minutes` the full one and `host` the slim one:

- **`proof`.** A document is removed, and once the server says that is complete, every object of the index's copy in the bucket is read for its text and its vectors, those that the copy's record `current` names and all others. Both must have been there before. Then searches with a filter run while documents move in and out of it. Then the container is killed in writes, in a patch, in an ingest job, in an index build and in a removal, and every write it answered must be there when it is back. Then requests without a valid key must all get 401. Last, a data file of the documents table is deleted on the running server, which must [repair its index](operations.md#a-damaged-index): Cloudflare starts it again, every answered save is there, a removed document is not, and no record of the copy names a file that the bucket lacks. The run gives the time without answers.
- **`soak_minutes`.** Searches, puts, replacements and removals run together that long, with the number of documents staying the same. The run records the server's memory and what it is made of, the bucket's objects and bytes, each table's versions and files, and the times each minute, the longest search and write among them, and fails if one of them keeps growing. That takes three hours to tell. It also fails on a request that fails, and when the server ended and was started again, as it does to [repair a damaged index](operations.md#a-damaged-index), or says that its index is damaged. `node bench/container/soak.ts` does the same against a server on this machine. The release suite runs five minutes of it with 500 documents, on a real bucket, and fails on a request that fails.
- **`load`.** First one job of 100 notes is loaded, and the run gives where its time went, step by step, from the [server's metrics](operations.md#where-the-time-of-a-job-goes): reading, embedding, the vector cache, commits, the lock, the queue, upkeep and publishing to the bucket. It waits up to 15 minutes for the upkeep and the publishes to end, and a row says so when one had not. Then that many other notes of one sentence are loaded in jobs of 200, one after the other, and timed. The run gives the same steps for the last 1,000 of them, when the index is largest. An upkeep or a publish that began before them and ended among them counts whole. It prints the ten slowest jobs, after one that failed, each with the server's log lines of the [upkeeps and slow publishes](operations.md#what-ran-beside-a-slow-save) that ran beside it. A run of 10,000 notes with the full image on `standard-4` fails when they took more than 10 minutes. Any other only gives the time.
- **`awake_minutes`.** The full image is deployed beside a bucket made for the run, and must start without a request. It then gets none for that many minutes, and its process must be the same one after it. Its process is killed, once with no request after it and five times under requests, and must come back by itself. Those five give the time to the first search, typical and worst. A deploy that changes nothing must leave the process alone. Then the server is updated while it is searched and written to, and while the object that decides which server takes the requests keeps being lost: no search may fail and no save may be missing. The next update has a server that cannot start: the old one must go on, also when it is killed, and `status` must name the failure. A last deploy repairs it.
- **`host`.** The app of [In your own Worker](deploy.md#in-your-own-worker) is deployed as that page has it, with a cron trigger and a Durable Object of its own beside it. Its server must start without a request, and the app's own route must find a document in it. The index is backed up while the server runs, the server is killed and must come back, and an update moves it to another image and to the backup while the app searches: no search may fail. Then the older image is deleted. It takes about 20 minutes.

The workflow runs in a Cloudflare account of its own, on the Workers Paid plan, and reads three secrets: `BENCH_CLOUDFLARE_API_TOKEN` (an API token with Workers Scripts, Containers and Workers R2 Storage edit, and AI Gateway run), `BENCH_CLOUDFLARE_ACCOUNT_ID` and `BENCH_CLOUDFLARE_GATEWAY_ID` (the name of an AI Gateway in the account). The gateway needs credits only when `images` names the slim one. It keeps the collections in a bucket it creates, `groveindex-bench-west`, and uses the token as the bucket's S3 credentials. Each run names what it deploys `groveindex-<name>-<run id>`, and removes both Workers, the server's container and images, and an index of its own when it ends, also after a failure or a cancel. If its last step "Remove the server and its index" did not pass, run the workflow with `remove_only` and that whole name: a container left behind keeps billing.

### Corpus

The maintainers approved this mix on 2026-12-25, and every measurement of scale uses it. For 1,000,000 documents:

| Medium | Documents | Views of one | Rows of one | Rows |
| --- | ---: | --- | ---: | ---: |
| Texts | 600,000 | 3 pages of one passage | 4 | 2,400,000 |
| Images | 380,000 | 1 image | 2 | 760,000 |
| Recordings | 15,000 | 5 minutes: 30 windows of sound, 6 passages of transcript | 37 | 555,000 |
| Videos | 5,000 | 5 minutes: 30 frames, 30 windows of sound, 6 passages of transcript | 67 | 335,000 |
| Records, one for each document | | | 1 | 1,000,000 |
| All of the collection | 1,000,000 | | | 5,050,000 |
| Second collection, texts | 50,000 | 3 pages of one passage | 5, with its record | 250,000 |

A document has a row for each view and one for its own title and fields. All 5,300,000 rows are in one table, told apart by their collection, so a search of one collection has to leave the other out. Fewer documents have the same shares: 100,000 make 505,000 rows, and 5,000 texts beside them 25,000.

Each passage is six sentences of these docs. Its vector is the mean of those sentences' own embeddings with a little noise. One document of ten is about a single topic: its sentences are neighbours in the docs, so its vectors lie near others. An image's or a frame's vector lies between those of two of 64 drawn pictures, and a sound's between those of two of 64 made sounds. The rankings mean nothing; the sizes and the work are those of a real collection.

Each document has a content hash of its own, and so has each frame and window of sound: a hash of its name is in its bytes. So a lookup by hash finds one document. `node bench/container/build.ts` makes the rows and their vectors itself and appends them to the tables with LanceDB, 2,500 documents at a time, with no indexer (`bench/container/writer.ts`). It builds the search indexes once at the end and then uploads the copy. A test checks that the rows and vectors are those that the indexer writes for the same documents. The kept copy's name has the number of the recipe (`RECIPE`, `bench/container/collection.ts`), so a change of what the documents or their vectors are made of builds every size again.

Measured on 2026-12-25 with random vectors of the full image's sizes in place of its models, with 4 processors of a machine busy with other work and without a bucket: 40,000 documents took 107 seconds and 2 GB on the disk. At that rate 1,000,000 take about 45 minutes and 50 GB, and then the time of the models and the upload of the copy. The process held 0.8 to 1.1 GB while it wrote the rows, and 2.4 GB at most, while the search indexes were built. That was 1.2 GB for 10,000 documents, so 1,000,000 can take about 40 GB.

### Reproduce the numbers

With the three secrets in the repository:

1. **100,000 documents:** start `container-bench.yml` with `documents` 100000, `images` `full` and `size` `every`. Start it again with `images` `slim`, once the gateway has credits. For the disk that they need, start it with `images` `full`, `size` `standard-2` and `change_minutes` 25.
2. **10,000 documents:** the same with `documents` 10000. `candidate.yml` runs the other collections and checks, and both of these numbers of documents on `standard-4`.
3. **1,000,000 documents, the build:** start `container-bench.yml` with `documents` 1000000, `build_only`, and a `runner` with at least 4 processors, 64 GB of memory and 250 GB of free disk.
4. **1,000,000 documents, the runs:** the same `documents` and `runner`, `server` `runner`, and `size` in numbers. Start it for each size with `measure` `searches`, and again with `flat`. Start it with `quality`, `indexes` and `lookups` for one size, each a run of its own. The runner needs more processors and memory than that size. The measuring step ends after 300 minutes. At a slow 10 MB a second one download of the index takes about 85, and none of these parts has more than two. Leave out `starts`, whose 12 downloads can take 17 hours.

Each run shows its rows in its summary and keeps them for 90 days as the artifact `container-<name or run id>`. The sentences after the first table name the smallest size within each bar, or say how far each size is from it. `standard-1` is too small for the full image and its models.

### Measured on Cloudflare

Measured on 2026-12-25 with 1.0.0-rc.3, the full image and the [corpus](#corpus), with the server and its bucket in western North America and the caller's Worker in Seattle. Each row is one run on its own `standard-4` server. The 1,000,000 documents ran in Docker on a GitHub machine with 8 processors and 24 GiB for the server, as their index is larger than a Cloudflare container's disk, and the caller was on the same machine.

**The machine decides much of it.** Cloudflare picks the machine at each start and offers no choice of its processor. The same version with the same 100,000 documents was about twice as slow or more on an older processor that others were using too. That was two of three runs, and all three are below. With 1,000 documents one of the restarts moved the server to another machine, so the rows of its searches and of its saves name different processors, and the one after the kill is not known.

**Searches**, 200 of each kind, 4 at a time, and the median of searches sent one at a time. Milliseconds from the call to the answer:

| Documents | Processor | Words, median | Words, 95% within | Words, one at a time | Image, median | Image, 95% within | Image, one at a time |
| ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 1,000 | EPYC 7713 | 503 | 668 | 191 | 1,147 | 1,517 | 350 |
| 10,000 | EPYC 9965 | 372 | 505 | 155 | 536 | 647 | 180 |
| 100,000 | EPYC 9684X | 512 | 736 | 206 | 665 | 809 | 238 |
| 100,000 | EPYC 7713 | 1,282 | 1,744 | 479 | 1,515 | 2,296 | 532 |
| 100,000 | EPYC 7713 | 1,105 | 1,402 | 376 | 1,321 | 1,887 | 414 |
| 1,000,000 | EPYC 9V74 | 1,270 | 1,566 | 382 | 724 | 1,122 | 310 |

**The slim image**, whose words are embedded by BGE base and which has no model for pictures or sound, answered 95% of the searches by words within 242 ms with 10,000 documents on the EPYC 9965. The median was 163 ms, and 98 ms one at a time. The server used 1.8 GB of memory at the end. This run is of 1.0.0-rc.4.

**Again with 1.0.0-rc.4**, on newer processors with 40 searches of each kind. Milliseconds within which 95% were answered:

| Documents | Processor | Words | Image | Put | Put, without the upload |
| ---: | --- | ---: | ---: | ---: | ---: |
| 1,000 | EPYC 9965 | 262 | 476 | 2,411 | 614 |
| 10,000 | EPYC 9684X | 414 | 935 | 1,721 | 987 |
| 100,000 | EPYC 9965 | 704 | 732 | 1,698 | 1,148 |

On the newer processors `standard-4` met the interactive ceiling of 1,000 ms for both kinds. It met the aim of 500 ms for words with 1,000 documents, and with 10,000 in one of two runs. With 1,000,000 documents the ceiling was missed by 566 ms for words and 122 ms with a picture. Searches through the vector indexes found at least 99.5% of the ten nearest documents.

**Saves beside searches.** Notes put one after the other while searches by words go on, from the put to its answer in milliseconds. The answer waits for the upload to the bucket:

| Documents | Processor | Put, median | Put, 95% within | Words meanwhile, 95% within |
| ---: | --- | ---: | ---: | ---: |
| 1,000 | EPYC 9965 | 1,714 | 2,453 | 291 |
| 10,000 | EPYC 9965 | 1,414 | 1,882 | 590 |
| 100,000 | EPYC 9684X | 1,368 | 1,769 | 881 |
| 100,000 | EPYC 7713 | 2,881 | 6,559 | 2,693 |
| 100,000 | EPYC 7713 | 3,188 | 8,906 | 2,372 |
| 1,000,000 | EPYC 9V74 | 1,182 | 1,644 | 1,849 |

**How much of a save is the upload.** 100,000 documents on newer processors, 95% of the puts within, in milliseconds. More processors do not make the upload faster. Commit `96a9c4ef` is the one before 1.0.0-rc.4, with the same way of saving:

| Size | Processor | In all | Without the upload |
| --- | --- | ---: | ---: |
| `standard-4` | EPYC 9684X | 1,769 | 1,250 |
| `standard-4`, commit `96a9c4ef` | EPYC 9684X | 2,585 | 1,191 |
| 8 processors, 24 GiB, commit `96a9c4ef` | EPYC 9684X | 5,038 | 1,417 |
| 8 processors, 24 GiB, commit `96a9c4ef` | EPYC 9965 | 7,722 | 1,504 |

With the slim image and 10,000 documents, 95% of the puts took up to 2,245 ms in all.

**While a field changes** in 1% of the documents each minute, in ten patches a minute. With 100,000 documents on `standard-4` at commit `4034da59`, over 30 minutes, none of the 300 patches was refused. Half were answered within 4.4 seconds, 95% within 9.4, and the longest took 15.4. With 10,000 documents on the slim image, at commit `96a9c4ef`, the longest took 9.1 seconds. With 1,000,000 documents saves were refused with `store_locked` for over four minutes in a row.

The longest commit of the documents table in one of these puts took 499 ms with 100,000 documents on the EPYC 9684X, and 878 ms with 1,000,000.

**Lookups and narrowed searches**, 4 at a time, on the EPYC 9684X with 100,000 documents and the EPYC 9V74 with 1,000,000. Milliseconds within which 95% were answered:

| What is asked | 100,000 | 1,000,000 |
| --- | ---: | ---: |
| `get` by id | 95 | 250 |
| Rank 25 named documents | 364 | 695 |
| `like` by id | 231 | 848 |
| `like` by address | 212 | 481 |
| `like` by hash | 214 | 480 |
| `list` 50 of 1% | 245 | 635 |
| Words among 1% of the documents | 566 | 2,058 |
| Words among 10% of the documents | 696 | 2,487 |

With 100,000 documents, 95% of the searches by words in the second collection, 5,000 texts in the same index, took up to 397 ms.

**What the indexes save.** The lookups of one document's rows in LanceDB alone, one at a time, with 1,000,000 documents. The median in milliseconds:

| Lookup | With its index | Without |
| --- | ---: | ---: |
| Rows by `key` | 1.6 | 73 |
| Rows by `id` | 44 | 108 |
| Rows by `uri` | 44 | 108 |
| Rows by `sha256` | 45 | 131 |
| Sources by collection and path | 45 | 94 |
| Cached vectors by embedder and hash | 50 | 101 |

**While files grow.** Searches by words, one at a time, did not get slower with the number of files of the documents table: with 100,000 documents, 95% took up to 641 ms with 90 to 99 files and 376 ms with 150 to 159. With 1,000,000 documents it was 624 ms with 840 to 849 files and 782 ms with 980 to 989, and up to 1,775 ms in between. The upkeep merges the files when it runs, which is due once more than 500 rows, or 0.5% of them in a larger table, wait outside the text index.

**After a kill.** The server's process was killed once in each run, with nothing else going on. Seconds from the kill to the first search by words that was answered, and to the first save. The new server downloads the index in that time:

| Documents | Index in the bucket | Processor | First search | First save |
| ---: | ---: | --- | ---: | ---: |
| 1,000 | 45 MB | not known | 14 | 21 |
| 10,000 | 459 MB | EPYC 9965 | 30 | 36 |
| 100,000, 1.0.0-rc.4 | 4,641 MB | EPYC 9965 | 58 | 60 |
| 100,000 | 4,641 MB | EPYC 9684X | 71 | 73 |
| 100,000 | 4,641 MB | EPYC 7713 | 116 | 119 |
| 100,000 | 4,641 MB | EPYC 7713 | 129 | 132 |
| 1,000,000 | 46,371 MB | EPYC 9V74 | 228 | 235 |

A restart does not write the index again: in the five minutes after it, under 4% of its size came to the bucket in new table files.

**Loading.** 10,000 notes of one sentence, in jobs of 200 one after the other, took 4.2 minutes on `standard-4` with the full image and 3.9 with the slim one.

**Hours of mixed work**, the `soak_minutes` run: four hours of searches, puts, replacements and removals together, with 10,000 documents and the full image on `standard-4`. No request failed, the server never ended, and nothing kept growing by the run's own check. The means of the first and the last half hour:

| | First | Last |
| --- | ---: | ---: |
| Memory of the server | 4.0 GB | 6.8 GB |
| Searches, 95% within | 836 ms | 997 ms |
| Writes, 95% within | 2.4 s | 4.9 s |

- The memory grows while LanceDB's caches fill, up to their [limit](operations.md#memory) of a quarter of the server's memory, which is 3.3 GB here. They held 2.9 GB in the last half hour. The rest grew by under 0.1 GB in the last hour and a half.
- Searches took about as long from the second hour on, 944 to 1,010 ms. The times of writes went up and down between the half hours, 2.4 to 4.9 s, and most of a slow one is the wait for the copy in the bucket.

**Kills, removal and filters**, the `proof` run on `standard-2`:

- 11 kills: five in a write, two in a merge of files, and one each in an index build, a patch, an ingest job and a removal. No answered write was lost. The next write was answered 40 to 81 seconds after the kill, which includes checking that nothing was missing.
- The removal of a document was answered after 0.8 seconds and complete after 226 seconds. No object in the bucket then held its text or its vector.
- 4,450 searches with a filter ran while documents moved in and out of it 542 times. None returned a document that had left before the search began, or missed one that stayed.
- 8 requests without a valid key all got 401.

## Hand-run workflows

`bench/workflows/search-bench.yml` runs the bench's three steps by hand (card texts, relevance, bench) and fails on a missed bar. It is a complete GitHub Actions workflow, run once it is placed under `.github/workflows/`, and reads the secret `AI_GATEWAY_API_KEY`. Four hand-run workflows are installed under `.github/workflows/`: `reranker-bench.yml` scores the [hosted rerankers](#rerankers), `container-bench.yml` measures the [Cloudflare template](#cloudflare-container), `language-bench.yml` runs the [language bench](#language-bench), and `media-bench.yml` runs the media bench once per CLAP dtype and scene threshold in its matrix, with the selected speech model (default `parakeet-tdt-0.6b-v3`), and fails a run on a missed bar. `media-bench.yml` reads no secrets.

### Comparing word rankings with Media bench

With `baseline` empty, Media bench runs the media matrix alone. After applying the comparison workflow, use two dispatches on the candidate branch.

1. Set `baseline` to the original commit and leave `manifest` empty. Only the baseline runs. `bench/search/mixed.ts` builds a folder of 16 Markdown notes and 16 rendered screenshots. The summary shows each answer’s top-five rank with the Markdown filter, with all signals and with screenshot names, OCR or picture vectors omitted in turn. Read the recoveries and losses alongside the top hits and signals in the artifact. An omission measures the effect of removing that signal in this folder. Several signals can interact.
2. Supply the same `baseline` and a `manifest` ref containing a prepared `bench/manifest.json`. The mixed job runs the same fixture on both revisions. It checks that the target picture comes first for its description and that mixed search finds at most one fewer answer than filtered search. The pictures and documents jobs run their existing suites, and each media matrix job measures both revisions. `bench/search/compare-search.ts` writes paired figures to the job summaries and fails on a decline in the compared quality measures. Download the artifacts for individual results.

The checked-in picture manifest lacks card texts and judgements. A maintainer can reuse a prepared ref or install the Search bench workflow described above, run the paid `card-texts` step, put the resulting artifact at `bench/manifest.json` on a preparation branch, then run `relevance` on that branch and commit its resulting manifest there. Use that final commit as `manifest` for both runs. The pool reflects the ranking used during preparation. An unjudged picture newly retrieved in the first five counts as irrelevant, so inspect those results when interpreting a change.
