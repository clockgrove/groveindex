# Search bench

The bench measures GroveIndex search on a labelled library of images. It lives in `bench/`.

## Method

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

| Id                    | Measure                                                 | Bar       | Where         |
| --------------------- | ------------------------------------------------------- | --------- | ------------- |
| look-category         | By look: at least 3 of the top 5 share the kind         | >= 0.85   | dispatch      |
| look-recall10         | By look: recall@10, same kind and group                 | >= 0.65   | dispatch      |
| look-pixel16          | By look: recall@10 on pixel art                         | >= 0.50   | dispatch      |
| words-image-p5        | By words, P@5: image vector only                        | >= 0.45   | dispatch      |
| words-shipped-p5      | By words, P@5: shipped mode                             | >= 0.65   | dispatch      |
| filters-rebuild       | Filters return only matching rows; rebuild is identical | = 100%    | test          |
| text-query-p95        | Text query p95                                          | <= 150 ms | reference box |
| image-query-p95       | Image query p95                                         | <= 500 ms | reference box |
| search-10k            | Search over 10,000 documents, fresh                     | < 1000 ms | reference box |
| indexing              | Indexing, per image                                     | <= 150 ms | reference box |
| freshness-2000        | Freshness, no changes, 2,000 files                      | <= 100 ms | reference box |
| media-sound-recall10  | Sound: recall@10                                        | >= 0.85   | dispatch      |
| media-sound-mrr       | Sound: mean reciprocal rank                             | >= 0.55   | dispatch      |
| media-sound-moment    | Sound: moment accuracy                                  | >= 0.90   | dispatch      |
| media-speech-recall10 | Speech: recall@10                                       | >= 0.85   | dispatch      |
| media-speech-mrr      | Speech: mean reciprocal rank                            | >= 0.50   | dispatch      |
| media-speech-moment   | Speech: moment accuracy                                 | >= 0.85   | dispatch      |
| media-video-recall10  | Video: recall@10                                        | >= 0.85   | dispatch      |
| media-video-mrr       | Video: mean reciprocal rank                             | >= 0.80   | dispatch      |
| media-video-moment    | Video: moment accuracy                                  | >= 0.65   | dispatch      |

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

The committed manifest has no card texts or judgements yet. They come from the hosted run, `bench/workflows/search-bench.yml`, and until then the bench refuses to score by words. The image quality bars were set on the earlier library and are re-set from the hosted run on this one.

The paid steps (card texts and judgements) go through the bench's model client, `bench/model-client.ts`. It uses the AI SDK through the AI Gateway. The key is read from `AI_GATEWAY_API_KEY`. The endpoint may be set with `AI_GATEWAY_BASE_URL`. The client refuses before any request when there is no key. `--max-calls` caps each run: 700 vision calls and 2000 judge calls by default. Both steps save the manifest after every answer.

## Sources and manifest

`bench/sources.json` is the list of picks: for each image, its Commons file, kind and group. `bench/build-manifest.ts` resolves each file through the Commons API and downloads it. It keeps only files under CC0 or CC BY, and refuses any other licence, share-alike included. A CC BY file must name its creator. It writes `bench/manifest.json` and `bench/ATTRIBUTION.md`, which credits every image with its creator, licence and source page. Every request names the bench and the project's address in its User-Agent, as Wikimedia's robot policy asks; Wikimedia answers a generic one 429.

An image is fetched from `upload.wikimedia.org`: the 500-px thumbnail for an SVG or a file wider than that, else the original. Its sha256 is checked on every fetch (`bench/fetch.ts`).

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

The fixture runs offline with two temporary Markdown files and the scripted embedder. It exercises the conversion, indexing and search path in the tests. For the full run, install the default local models once with the setup command above. The runner opens the same local index configuration as the CLI, loading the MiniLM text encoder and cross-encoder, SigLIP2 and CLAP from the models folder (overridable with `GROVEINDEX_MODELS`). It downloads 19 files from pinned URLs, checks each SHA-256 before writing it, then syncs the folder through GroveConvert into a fresh local index. The files and index live in a temporary directory removed after the run. Only labels, credits and measurements live in the repository.

Each query runs in `hybrid`, `keyword` and `vector` mode. `byMode` reports quality and the observed signals for each. The offline test checks the answering sections and signal families in all three modes. The full run compares hybrid quality (`quality`) with the document bars.

### Documents and labels

The attribution files under `bench/documents/` double as download manifests. Each gives the title, author, licence, licence link, source URL and digest for each file.

- [office.json](../bench/documents/office.json) covers Microsoft MarkItDown's MIT-licensed Word documents, PowerPoint slides and Excel workbooks.
- [pdf.json](../bench/documents/pdf.json) covers Posit's text-layer reference sheets (CC BY-SA in the footers and CC BY 4.0 in the repository) and the Forat Electronics scan (CC BY-SA 3.0 in OCRmyPDF's REUSE metadata).
- [web.json](../bench/documents/web.json) covers the Markdown Open Source Guides (CC BY 4.0) and Creative Commons HTML legal texts (CC0 1.0).

Each matching `*-queries.json` pairs written questions with the file and location containing the answer. Labels come from reading the sources and checking converted locations, using the transcription for the scan. Literal questions use words from the source. Paraphrases ask for the same sort of information in different language, often with little vocabulary in common. Where the paper and slides overlap, the question can specify which one to consult.

### Document bars

Every question searches the entire index. Recall@10 averages the fraction of relevant documents in the first ten distinct documents. MRR averages the reciprocal rank of the first relevant document across the full ranking, with zero for a miss. Anchor accuracy counts questions whose first hit has both the right document and the answering page, section path or slide, or an overlapping cell range on the right sheet. A missing anchor misses. Format groups use the answer's format and keep the global ranking.

The baseline below used the default local setup on Linux with Node 26.15.0 and GroveConvert 1.7.1. MiniLM embeds each passage with its title and heading path. The cross-encoder reranks the first ten fused results when they include a text or transcript hit. Values are rounded here. The full run exits unsuccessfully if a group is missing, a count changes or any quality measure falls below its exact [bar](../bench/documents/bars.json). Use `node bench/documents/run.ts --measure` to collect a candidate baseline without comparing it. Review the report's `quality` object before updating the bars.

| Group      | Questions | Recall@10 |    MRR | Anchor accuracy |
| ---------- | --------: | --------: | -----: | --------------: |
| Overall    |       200 |    0.9750 | 0.7967 |          0.6300 |
| literal    |       101 |    1.0000 | 0.9583 |          0.8911 |
| paraphrase |        99 |    0.9495 | 0.6318 |          0.3636 |
| docx       |        24 |    1.0000 | 0.7079 |          0.5000 |
| pptx       |        15 |    1.0000 | 0.6322 |          0.4000 |
| xlsx       |        31 |    0.8387 | 0.7746 |          0.6774 |
| scan       |        14 |    1.0000 | 0.9286 |          0.8571 |
| pdf        |        36 |    1.0000 | 0.8813 |          0.6111 |
| md         |        60 |    1.0000 | 0.7863 |          0.6333 |
| html       |        20 |    1.0000 | 0.8479 |          0.7500 |

The scan group covers a single document, so its scores give limited evidence about OCR across other scans.

Another run measured 11,633 ms per MB of input during sync, including conversion and indexing, and 4,306 MB peak resident memory across the process. Both use decimal MB. These measurements describe the machine and run and have no pass threshold.

### Hosted rerankers

```sh
node bench/documents/run.ts --measure --reranker openrouter/cohere/rerank-5-pro
```

Scores the same questions with a [hosted reranker](models.md#hosted-rerankers), whose key is in its route's own variable, and reports `rerankedQuality` with the requests, tokens and dollars the route reported. It sends the query and passages of every question to the service and is billed. Add `--allow-retention` where the reranker needs it, and `--context` for how often the returned text answers. A request that fails stops the run.

`reranker-bench.yml`, started by hand, scores every hosted reranker this way, and the local one beside them. Each has a job of its own, so one that fails leaves the others' results. A job first sends two small searches, then runs `--measure` and `--context`, and writes one row to the run's summary and its two reports to an artifact. It reads the secrets `AI_GATEWAY_API_KEY` and `OPENROUTER_API_KEY`; a route without its secret is skipped, and its row says so. The `reranker` input runs one of them alone.

### Text returned with a hit

```sh
node bench/documents/run.ts --context
```

The bars score which document and place come first. This run scores what a reader gets: whether the returned text holds the answer. Each question in the `*-queries.json` files quotes the words that answer it, and a hit answers when its document is the right one and its text holds every quote, whatever the punctuation and Markdown. The passage is a hit's `text`; the other rows are its [`context`](concepts.md#context) at each limit.

The questions are split in two by the answer's document. The limit was chosen on one half, of 103 questions, and the other 97 check it. Characters are the mean the first hit returned.

| Returned text    | Choosing: first hit | First three | Characters | Checking: first hit | First three | Characters |
| ---------------- | ------------------: | ----------: | ---------: | ------------------: | ----------: | ---------: |
| Passage          |               49.5% |       53.4% |        719 |               47.4% |       53.6% |        629 |
| Context of 2,000 |               58.3% |       68.9% |      1,607 |               59.8% |       70.1% |      1,490 |
| Context of 4,000 |               70.9% |       82.5% |      3,312 |               66.0% |       79.4% |      3,093 |
| Context of 8,000 |               71.8% |       85.4% |      5,548 |               68.0% |       82.5% |      5,444 |

An MCP `find` returns up to 8,000 characters, which puts answers first. 4,000 comes close at under 60% of the text.

Context is drawn from five passages because that beats widening one. With GroveConvert 1.5.0, the best passage alone, widened to its page or section within 8,000 characters, answered 64.1% and 57.7% with the first hit, in about 3,000 characters.

Longer passages did not help. With GroveConvert 1.5.0, `nomic-embed-text-v1.5`, whose window is 8,192 tokens, and a context of 8,000 characters:

| Passages embedded                               | Choosing: first hit | First three | Checking: first hit | First three |
| ----------------------------------------------- | ------------------: | ----------: | ------------------: | ----------: |
| Up to 256 tokens, with title and headings       |               70.9% |       81.6% |               70.1% |       84.5% |
| Up to 400 tokens, with title and headings       |               67.0% |       79.6% |               62.9% |       79.4% |
| Up to 600 tokens, with title and headings       |               67.0% |       78.6% |               60.8% |       79.4% |
| Up to 1,000 characters, with title and headings |               71.8% |       80.6% |               66.0% |       82.5% |
| Up to 2,000 characters, with title and headings |               68.0% |       77.7% |               64.9% |       81.4% |
| Up to 2,000 characters, alone                   |               64.1% |       72.8% |               64.9% |       77.3% |

Hosted models, whose tokenizer is not at hand, get up to 1,000 characters with title and headings.

### Compare text models

After setup, run `node bench/documents/compare.ts`. It uses the installed SigLIP2 and CLAP models and downloads any missing [pinned candidates and cross-encoder](../bench/documents/candidates.json). Each candidate gets a fresh index of the same files. The comparison reports the quality of a search without reranking and with `ms-marco-MiniLM-L-6-v2`.

| Text encoder            |       Bytes | Sync ms/MB | Recall@10 |    MRR | Anchor accuracy | Reranked MRR | Reranked anchor accuracy |
| ----------------------- | ----------: | ---------: | --------: | -----: | --------------: | -----------: | -----------------------: |
| `bge-small-en-v1.5`     |  34,726,871 |     14,560 |    0.9650 | 0.6556 |          0.4100 |       0.7820 |                   0.6300 |
| `multilingual-e5-small` | 135,392,016 |     14,920 |    0.9600 | 0.6262 |          0.3900 |       0.7965 |                   0.6500 |
| `all-MiniLM-L6-v2`      |  23,685,047 |     10,190 |    0.9700 | 0.7065 |          0.4600 |       0.8046 |                   0.6300 |

Reranking changes the order within the first ten hits, so recall@10 stays fixed. MiniLM had the highest paraphrase recall@10 (0.9394) and MRR (0.5832 before reranking, 0.6389 after). All three encoders reached 1.0000 recall@10 on literal questions. The default uses MiniLM with reranking for the strongest overall MRR and the fastest sync. After reranking, anchor accuracy differs by at most four questions of 200. The sync times are from a run with GroveConvert 1.5.0.

### Score a hosted embedder

`node bench/documents/hosted.ts <route>/<vendor>/<model> --embedder-key-env <NAME>` scores a hosted embedder on the same files and questions, and reports the tokens and dollars the service says it used. It is billed to the key in that variable. `--embedder-dimension` and `--allow-retention` work as on the CLI. `--once` sends one request with two short texts and scores nothing. `node bench/documents/hosted.ts local` scores the default text encoder in the same way, for comparison. Nothing is reranked: the local reranker does not run beside a hosted embedder.

| Text encoder                                     | Vectors alone: MRR | Right document and place first | With full text (default): MRR | Right document and place first | Tokens |    Cost |
| ------------------------------------------------ | -----------------: | -----------------------------: | ----------------------------: | -----------------------------: | -----: | ------: |
| `all-MiniLM-L6-v2`, local                        |             0.8728 |                          65.0% |                        0.8080 |                          61.5% |        |         |
| `openrouter/openai/text-embedding-3-small`, 1536 |             0.9372 |                          77.0% |                        0.8556 |                          65.5% | 58,449 | $0.0012 |
| `openrouter/openai/text-embedding-3-large`, 3072 |             0.9548 |                          83.0% |                        0.8523 |                          67.5% | 58,449 | $0.0076 |

Run at `4b5d85c` on December 23, 2026, with zero data retention. The tokens and cost cover the 19 documents and each question three times, as OpenRouter reported them. For all three encoders, a search by vectors alone (`mode: "vector"`) ranks these questions better than the default search, which combines them with full text. With its local reranker, the default search reaches 0.8147 and 64.0% with MiniLM.

### Compare a local text endpoint on the fixture

After setup, start an [OpenAI-compatible local embedding server](hosted.md) and use its base URL and model name. The comparison builds two fresh indexes of the same two Markdown files, first with the installed default MiniLM and then with the endpoint. Both runs use only the selected text encoder and omit reranking. Each prints one JSON report with scores under `byMode`.

```sh
node bench/documents/compare.ts --fixture --text-url http://127.0.0.1:11434/v1 --text-model multilingual-e5-small
```

At `1308266` on Linux with Node 26.15.0, both encoders ran on CPU and returned 384-dimensional vectors. A temporary Node HTTP server served the [pinned multilingual E5 model](../bench/documents/candidates.json) on loopback. To match its configuration, load that candidate with [`loadTextModel`](../src/text-model.ts) and pass the input strings from each `POST /v1/embeddings` to `embedTexts` unchanged, without query or passage prefixes.

| Text encoder            | Route    | Quantized ONNX bytes | Vector recall@10 | Vector MRR | Vector anchor accuracy |
| ----------------------- | -------- | -------------------: | ---------------: | ---------: | ---------------------: |
| `all-MiniLM-L6-v2`      | Default  |           22,972,370 |             1.00 |       1.00 |                   1.00 |
| `multilingual-e5-small` | Endpoint |          118,308,185 |             1.00 |       1.00 |                   1.00 |

Hybrid and keyword search also returned the answering section first for both literal queries. With only two documents, both fit inside the top ten. The fixture checks that the endpoint works end to end, but cannot establish a quality advantage for the larger model.

## Language bench

Measures searches in English, Spanish, German, Japanese, Chinese, Arabic and Hindi. [Models](models.md#languages-other-than-english) says which settings to use for each.

```sh
node bench/languages/run.ts --fixture
node bench/languages/run.ts --model all-MiniLM-L6-v2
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

### Questions and documents in one language

With the default local model, `all-MiniLM-L6-v2`. "Both, reranked" is what a local search does by default.

| Language |       Keyword |        Vector |          Both | Both, reranked | Keyword, reranked |
| -------- | ------------: | ------------: | ------------: | -------------: | ----------------: |
| English  | 0.912 ± 0.018 | 0.897 ± 0.019 | 0.940 ± 0.014 |  0.965 ± 0.012 |     0.951 ± 0.015 |
| Spanish  | 0.828 ± 0.025 | 0.449 ± 0.035 | 0.665 ± 0.032 |  0.726 ± 0.030 |     0.764 ± 0.027 |
| German   | 0.811 ± 0.026 | 0.530 ± 0.035 | 0.716 ± 0.029 |  0.742 ± 0.028 |     0.742 ± 0.028 |
| Japanese | 0.781 ± 0.027 | 0.075 ± 0.017 | 0.263 ± 0.030 |  0.231 ± 0.026 |     0.392 ± 0.026 |
| Chinese  | 0.880 ± 0.022 | 0.145 ± 0.023 | 0.425 ± 0.034 |  0.325 ± 0.030 |     0.445 ± 0.027 |
| Arabic   | 0.691 ± 0.030 | 0.022 ± 0.009 | 0.186 ± 0.024 |  0.161 ± 0.020 |     0.267 ± 0.021 |
| Hindi    | 0.673 ± 0.031 | 0.026 ± 0.009 | 0.171 ± 0.024 |  0.198 ± 0.025 |     0.359 ± 0.025 |

With `multilingual-e5-small`:

| Language |       Keyword |        Vector |          Both | Both, reranked | Keyword, reranked |
| -------- | ------------: | ------------: | ------------: | -------------: | ----------------: |
| English  | 0.912 ± 0.018 | 0.929 ± 0.016 | 0.953 ± 0.013 |  0.967 ± 0.012 |     0.951 ± 0.015 |
| Spanish  | 0.832 ± 0.025 | 0.906 ± 0.019 | 0.907 ± 0.019 |  0.796 ± 0.024 |     0.764 ± 0.027 |
| German   | 0.817 ± 0.026 | 0.903 ± 0.019 | 0.891 ± 0.020 |  0.764 ± 0.026 |     0.738 ± 0.028 |
| Japanese | 0.791 ± 0.026 | 0.889 ± 0.020 | 0.899 ± 0.019 |  0.390 ± 0.025 |     0.388 ± 0.026 |
| Chinese  | 0.880 ± 0.022 | 0.906 ± 0.019 | 0.925 ± 0.017 |  0.439 ± 0.027 |     0.450 ± 0.028 |
| Arabic   | 0.721 ± 0.030 | 0.851 ± 0.023 | 0.831 ± 0.025 |  0.285 ± 0.021 |     0.262 ± 0.021 |
| Hindi    | 0.692 ± 0.031 | 0.818 ± 0.025 | 0.812 ± 0.027 |  0.342 ± 0.024 |     0.341 ± 0.026 |

- MiniLM knows English. In Japanese, Chinese, Arabic and Hindi it finds little, and adding it to keyword search loses most of what keywords find.
- The default reranker knows English too. After the multilingual model it lowers the score in all six other languages. After MiniLM it raises Spanish, German and Hindi a little, but they stay below keyword search alone.
- Even with the multilingual model, Arabic and Hindi score 0.12 and 0.14 below English, by both together. The other four are 0.03 to 0.06 below.
- MiniLM reads 256 tokens at a time, so it cuts more passages in two, most of all in Arabic and Hindi. That is why keyword scores differ a little between the models.

### Questions in one language, documents in another

With the default local model:

| Questions → documents |       Keyword |        Vector |          Both | Both, reranked |
| --------------------- | ------------: | ------------: | ------------: | -------------: |
| Spanish → English     | 0.341 ± 0.037 | 0.315 ± 0.035 | 0.423 ± 0.037 |  0.415 ± 0.037 |
| German → English      | 0.367 ± 0.038 | 0.365 ± 0.035 | 0.454 ± 0.037 |  0.440 ± 0.036 |
| Japanese → English    | 0.064 ± 0.019 | 0.055 ± 0.016 | 0.098 ± 0.022 |  0.065 ± 0.017 |
| Chinese → English     | 0.065 ± 0.020 | 0.064 ± 0.018 | 0.086 ± 0.022 |  0.078 ± 0.021 |
| Arabic → English      | 0.040 ± 0.016 | 0.020 ± 0.010 | 0.038 ± 0.014 |  0.029 ± 0.011 |
| Hindi → English       | 0.031 ± 0.013 | 0.012 ± 0.008 | 0.033 ± 0.014 |  0.034 ± 0.014 |
| English → Spanish     | 0.355 ± 0.037 | 0.494 ± 0.037 | 0.522 ± 0.036 |  0.572 ± 0.036 |
| English → German      | 0.381 ± 0.037 | 0.472 ± 0.037 | 0.500 ± 0.036 |  0.545 ± 0.036 |
| English → Japanese    | 0.064 ± 0.020 | 0.118 ± 0.022 | 0.146 ± 0.025 |  0.118 ± 0.021 |
| English → Chinese     | 0.149 ± 0.028 | 0.180 ± 0.027 | 0.227 ± 0.031 |  0.222 ± 0.031 |
| English → Arabic      | 0.045 ± 0.017 | 0.042 ± 0.014 | 0.060 ± 0.018 |  0.058 ± 0.018 |
| English → Hindi       | 0.048 ± 0.017 | 0.032 ± 0.013 | 0.057 ± 0.018 |  0.058 ± 0.018 |

With `multilingual-e5-small`:

| Questions → documents |       Keyword |        Vector |          Both | Both, reranked |
| --------------------- | ------------: | ------------: | ------------: | -------------: |
| Spanish → English     | 0.341 ± 0.037 | 0.829 ± 0.024 | 0.773 ± 0.026 |  0.558 ± 0.032 |
| German → English      | 0.367 ± 0.038 | 0.837 ± 0.023 | 0.799 ± 0.025 |  0.567 ± 0.032 |
| Japanese → English    | 0.064 ± 0.019 | 0.741 ± 0.029 | 0.733 ± 0.029 |  0.268 ± 0.022 |
| Chinese → English     | 0.065 ± 0.020 | 0.663 ± 0.033 | 0.666 ± 0.033 |  0.252 ± 0.023 |
| Arabic → English      | 0.040 ± 0.016 | 0.652 ± 0.032 | 0.655 ± 0.032 |  0.218 ± 0.019 |
| Hindi → English       | 0.031 ± 0.013 | 0.739 ± 0.029 | 0.740 ± 0.029 |  0.250 ± 0.021 |
| English → Spanish     | 0.358 ± 0.037 | 0.870 ± 0.022 | 0.748 ± 0.028 |  0.662 ± 0.030 |
| English → German      | 0.386 ± 0.037 | 0.839 ± 0.024 | 0.702 ± 0.029 |  0.652 ± 0.030 |
| English → Japanese    | 0.066 ± 0.020 | 0.770 ± 0.028 | 0.719 ± 0.028 |  0.331 ± 0.025 |
| English → Chinese     | 0.149 ± 0.028 | 0.750 ± 0.028 | 0.702 ± 0.029 |  0.377 ± 0.028 |
| English → Arabic      | 0.045 ± 0.017 | 0.731 ± 0.029 | 0.687 ± 0.028 |  0.274 ± 0.021 |
| English → Hindi       | 0.049 ± 0.017 | 0.831 ± 0.024 | 0.785 ± 0.025 |  0.279 ± 0.021 |

Keywords find only what two languages write alike, such as names and numbers. With the multilingual model, vector search alone is as good as both together or better.

These are from GitHub's hosted runners, on CPU with Node 26.15.0.

### Qwen on Cloudflare

`language-bench.yml`, started by hand, runs the same bench. Its `cloudflare/qwen/qwen3-embedding-0.6b` choice makes about 9,700 calls to Workers AI for some 800,000 tokens, about $0.01. It reads the secrets `BENCH_CLOUDFLARE_API_TOKEN`, `BENCH_CLOUDFLARE_ACCOUNT_ID` and `BENCH_CLOUDFLARE_GATEWAY_ID`. A text is sent once in a run, however many searches use it.

The mean reciprocal rank, without a reranker, at commit `27bd021`:

| Questions and documents |       Keyword |        Vector |          Both |
| ----------------------- | ------------: | ------------: | ------------: |
| English                 | 0.913 ± 0.018 | 0.933 ± 0.016 | 0.951 ± 0.013 |
| Spanish                 | 0.835 ± 0.025 | 0.900 ± 0.019 | 0.910 ± 0.018 |
| German                  | 0.817 ± 0.026 | 0.892 ± 0.019 | 0.894 ± 0.020 |
| Japanese                | 0.791 ± 0.026 | 0.875 ± 0.021 | 0.896 ± 0.019 |
| Chinese                 | 0.880 ± 0.022 | 0.906 ± 0.018 | 0.925 ± 0.017 |
| Arabic                  | 0.720 ± 0.030 | 0.842 ± 0.023 | 0.826 ± 0.025 |
| Hindi                   | 0.691 ± 0.031 | 0.796 ± 0.026 | 0.797 ± 0.027 |
| Spanish → English       | 0.341 ± 0.037 | 0.890 ± 0.020 | 0.815 ± 0.023 |
| German → English        | 0.367 ± 0.038 | 0.888 ± 0.020 | 0.846 ± 0.022 |
| Japanese → English      | 0.064 ± 0.019 | 0.833 ± 0.024 | 0.824 ± 0.025 |
| Chinese → English       | 0.065 ± 0.020 | 0.888 ± 0.020 | 0.887 ± 0.020 |
| Arabic → English        | 0.040 ± 0.016 | 0.787 ± 0.026 | 0.788 ± 0.026 |
| Hindi → English         | 0.031 ± 0.013 | 0.758 ± 0.028 | 0.760 ± 0.028 |
| English → Spanish       | 0.357 ± 0.037 | 0.897 ± 0.019 | 0.766 ± 0.026 |
| English → German        | 0.386 ± 0.037 | 0.906 ± 0.018 | 0.750 ± 0.026 |
| English → Japanese      | 0.066 ± 0.020 | 0.891 ± 0.019 | 0.836 ± 0.021 |
| English → Chinese       | 0.149 ± 0.028 | 0.891 ± 0.020 | 0.824 ± 0.023 |
| English → Arabic        | 0.045 ± 0.017 | 0.851 ± 0.023 | 0.800 ± 0.024 |
| English → Hindi         | 0.049 ± 0.017 | 0.864 ± 0.021 | 0.822 ± 0.022 |

Within one language it scores about the same as `multilingual-e5-small`. Across languages it scores higher, and vector search alone is again as good as both together or better.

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
- `--speech parakeet-tdt-0.6b-v3|whisper-large-v3-turbo`: the speech model.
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

The bars hold for the default speech model, `parakeet-tdt-0.6b-v3`, too. Both models, with the code of `5eb363d` and the same CLAP and scene threshold:

| Id                      | Count     | Parakeet (default) | Whisper | Bar  |
| ----------------------- | --------- | ------------------ | ------- | ---- |
| `media-sound-recall10`  | 8 queries | 1.000              | 1.000   | 0.85 |
| `media-sound-mrr`       | 8 queries | 0.830              | 0.726   | 0.55 |
| `media-sound-moment`    | 11 clips  | 0.909              | 0.909   | 0.90 |
| `media-speech-recall10` | 8 queries | 1.000              | 1.000   | 0.85 |
| `media-speech-mrr`      | 8 queries | 0.813              | 0.750   | 0.50 |
| `media-speech-moment`   | 8 clips   | 1.000              | 1.000   | 0.85 |
| `media-video-recall10`  | 9 queries | 1.000              | 1.000   | 0.85 |
| `media-video-mrr`       | 9 queries | 0.907              | 0.944   | 0.80 |
| `media-video-moment`    | 9 clips   | 0.667              | 0.889   | 0.65 |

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
| ------------------------ | ------------------- | ------------- | ---------------- |
| Sound                    | 1.000 / 0.85        | 1.000 / 0.55  | 0.667 / 0.90     |
| Speech                   | 1.000 / 0.85        | 0.833 / 0.50  | 0.667 / 0.85     |
| Video                    | 1.000 / 0.85        | 0.792 / 0.80  | 0.250 / 0.65     |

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

From 10,000 vectors a space is searched through a [vector index](concepts.md#lancedb-indexes), which a store keeps in memory while it fits the cache, unlike the column. The index is LanceDB's `IVF_FLAT` with cosine distance and LanceDB's own settings: whole vectors, in groups of about 4,096.

A search reads the groups nearest the question (`searchEffort` 0.9, no limit on the groups read when those do not fill the answer). When its filter and the kinds it searches keep less than half of the rows, or fewer rows than it asks for, it reads every group, which compares every vector they keep. What they keep is counted first, and the count is kept until the next write. A table too small for a vector index is not counted.

These settings were measured on 2026-12-23 against comparing every vector. The collection is 100,000 texts that people wrote about photos, from the COCO 2017 captions and Localized Narratives, embedded with `all-MiniLM-L6-v2` (384 numbers each). The 400 questions are other people's captions of the same photos. The index had 24 groups. It ran in a folder on a local disk, on a machine shared with other work, with 4 threads for each library.

Without a filter, by how much of the index a search reads:

| `searchEffort` | Groups read | Same 10 | Same 100 | Median | 95th percentile | Processor time |
| -------------- | ----------: | ------: | -------: | -----: | --------------: | -------------: |
| 0.25           |   5.6 of 24 |  97.25% |   96.47% | 4.1 ms |          6.9 ms |         9.1 ms |
| 0.5            |   9.2 of 24 |  99.25% |   98.94% | 5.8 ms |          9.0 ms |        12.7 ms |
| 0.75           |  14.8 of 24 |  99.88% |   99.77% | 6.7 ms |          8.5 ms |        16.2 ms |
| 0.9            |  20.3 of 24 |  99.92% |   99.95% | 8.3 ms |         10.1 ms |        20.4 ms |
| 1              |    24 of 24 |    100% |     100% | 8.5 ms |         10.0 ms |        21.3 ms |
| No index       |           – |    100% |        – |  56 ms |           62 ms |         196 ms |

The share of the same 10 falls as groups are added, as a larger collection has more of them. With the same texts in 97 and in 390 groups, 0.5 found 97.2% and 93.4%, 0.75 found 99.65% and 99.35%, and 0.9 found 99.92% and 99.95%, reading 64% and 49% of the vectors.

With a filter, the same 10 at `searchEffort` 0.75, which reads less than the setting in use. Reading every group found 100% for each.

| Filter                 | Rows kept | Same 10 at 0.75 | A search reads |
| ---------------------- | --------: | --------------: | -------------- |
| All but one topic      |    95,595 |          99.80% | Nearest groups |
| One kind of text       |    80,000 |          99.80% | Nearest groups |
| Random half            |    50,000 |          99.78% | Nearest groups |
| The other kind of text |    20,000 |          99.60% | Every group    |
| Random tenth           |    10,000 |          99.75% | Every group    |
| Three topics           |    10,180 |          97.22% | Every group    |
| One topic              |     2,285 |          71.80% | Every group    |
| Random thousandth      |       100 |          94.13% | Every group    |

A topic is the texts with one word in them, so its matches lie together. A filter that matches fewer rows than a search asks for came back with rows that had no distance when only some groups were read (200 asked, 100 kept). Every row had one when every group was read.

Skipping the index (`bypassVectorIndex`) is not the fast way to compare the rows of a filter: it took 54 to 56 ms whatever the filter kept, because it reads the column. It is used only for a filter on named ids or hashes, where 100 rows took 10 ms.

Counting what a filter keeps took 2 to 5 ms. The index is 147 MB on disk, was built in 1.9 s, and the measuring process held 390 to 450 MB.

### Commits to a folder

A folder store forces every commit to the disk before it returns, as [what saved means](concepts.md#what-saved-means) describes. In four runs on 2026-12-23, each with 100 commits of one row of 768 numbers, the median was 21 to 57 ms. It was 8 to 13 ms when LanceDB left the writing to the system, as it does by default.

A `put` of one short document into an index of 300 makes about 12 commits and updates the indexes, with some 240 sync calls in all. Its median rose from 0.56 to 1.9 seconds, and that of a `put` of 60 documents from 0.9 to 2.3 seconds, so send documents together. Searches took the same time.

The machine was busy with other work, which slows every sync call. A disk that is slower to sync costs more, and a faster one less. To measure yours, set `TMPDIR` to a folder on it and run `node --test-name-pattern folder scripts/measure-commit.ts` from the repository root.

## Remote store round trip

```sh
node bench/remote.ts
```

This writes the labelled library's index to an object-store bucket under a prefix, by default a fresh one, `groveindex-bench/<UTC time>-<random>`. It rebuilds the index, then reads it back from a fresh read-only index. It fails if any search differs from a local index, including a search that throws on either side. Once it has compared, it drops every table it wrote under the prefix, whether it passed or failed; `--keep` leaves them for a look.

Environment:

- `BENCH_REMOTE_BUCKET`: a bucket name, or a `file://` folder.
- `BENCH_REMOTE_ENDPOINT`: the endpoint.
- `BENCH_REMOTE_REGION`: optional, default `auto`.
- `BENCH_REMOTE_PREFIX`: optional, the prefix to write under: path segments of letters, digits, `.`, `_` and `-` joined by `/`.
- `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY`: the credentials.

`--fixture` runs on the fixture with the scripted embedder.

The round trip also lists the collections under its prefix with `listCollections` and fails if the run's collection is missing, has another document count than the local index, does not name the embedder, or is joined by another collection.

The workflow `.github/workflows/search-remote.yml` runs this round trip by hand (`workflow_dispatch`) against a Cloudflare R2 bucket. It reads the secrets `R2_ACCOUNT_ID` (the endpoint is `https://<account id>.r2.cloudflarestorage.com`, region `auto`), `R2_BUCKET`, `R2_ACCESS_KEY_ID` and `R2_SECRET_ACCESS_KEY`; the key needs object read and write on the bucket. It writes under `groveindex-ci/<run id>-<run attempt>`. Its last step runs whether the round trip passed or failed: it deletes every object left under that prefix and fails if any remains.

## Cloudflare container

`.github/workflows/container-bench.yml` measures the [Cloudflare template](deploy.md#on-cloudflare) on Cloudflare, with the server and the bucket in western North America. It stops when the bucket is not in the region it asks for the server in. The caller's Worker runs near the GitHub runner, and the rows name where. `.github/workflows/candidate.yml` starts every run of it that a release needs, side by side.

- **Collection.** 100,000 documents in R2: 60,000 texts of three passages and 40,000 images, so 180,000 text and 40,000 image vectors. Each passage is six sentences of these docs. Its vector is the mean of those sentences' own embeddings with a little noise. One document of ten is about a single topic: its sentences are neighbours in the docs, so its vectors lie near others. An image's vector lies between those of two of 64 drawn pictures. The rankings mean nothing; the sizes and the work are those of a real collection. `node bench/container/build.ts` builds it once and keeps it for later runs.
- **Spaces.** The full image loads SigLIP 2, MiniLM and CLAP, and embeds the queries itself. The slim image runs as `cloudflare/baai/bge-base-en-v1.5`: Cloudflare embeds the documents, and [the image's copy of the model](hosted.md#words-embedded-on-the-server) the words of a search. The run first compares the vectors of both copies for the same texts, and stops when they differ (`node bench/container/same-model.ts`).
- **Warm searches.** A Worker beside the server runs 200 searches, 4 at a time, through the [client](library.md), each with its own [signed token](access.md#signed-tokens), and times each from the call to the answer. The run takes one container size (`size`, `standard-2` by default) or every size, and each runs words, then one image `like`. The ceiling is a p95 of 500 ms, and the smallest size within it is the one to use.
- **Finds the nearest.** Searches by vector alone, without a filter, with filters, and with a token whose own filter limits it, are compared with every vector in the bucket (`bench/container/quality.ts`). Each kind must find 95% of the ten nearest documents.
- **While documents are added.** The same searches by words, with other words, while notes are put one after the other. Each put is timed to its answer, and to the first search that finds the note.
- **Commits.** `node scripts/measure-commit.ts` times each commit of one table of 100,000 rows with their vectors. The longest must stay under the writer lease's 60 seconds.

With `storage_only` the workflow starts no container. It removes documents and collections from the bucket and looks for their text, ids and vectors in every object that is left (`test/erase-canary.test.ts`), fails if the bucket holds an unfinished upload, and times single writes and a load of 200 documents (`bench/write-time.ts`). It then deletes all it wrote.

Three more runs of the workflow check a deployed server in place of its speed, on an index of their own that they remove. The first two use the slim image:

- **`proof`.** A document is removed, and once the server says that is complete, every object in the bucket is read for its text. Then searches with a filter run while documents move in and out of it. Then the container is killed in writes, in a patch, in an index build and in a removal, and every write it answered must be there when it is back. Last, requests without a valid key must all get 401.
- **`soak_minutes`.** Searches, puts, replacements and removals run together that long, with the number of documents staying the same. The run records the server's memory and what it is made of, the bucket's objects and bytes, the table versions and the times each minute, and fails if one of them keeps growing. That takes three hours to tell. `node bench/container/soak.ts` does the same against a server on this machine.
- **`awake_minutes`.** The full image is deployed beside a bucket made for the run, and must start without a request. It then gets none for that many minutes, and its process must be the same one after it. Its process is killed, once with no request after it and three times under requests, and must come back by itself. A deploy that changes nothing must leave the process alone. Then the server is updated while it is searched and written to, and while the object that decides which server takes the requests keeps being lost: no search may fail and no save may be missing. The next update has a server that cannot start: the old one must go on, also when it is killed, and `status` must name the failure. A last deploy repairs it.

The workflow runs in a Cloudflare account of its own, on the Workers Paid plan, and reads three secrets: `BENCH_CLOUDFLARE_API_TOKEN` (an API token with Workers Scripts, Containers and Workers R2 Storage edit, and AI Gateway run), `BENCH_CLOUDFLARE_ACCOUNT_ID` and `BENCH_CLOUDFLARE_GATEWAY_ID` (the name of an AI Gateway in the account). The gateway needs credits, unless the run measures the `full` image alone (`images`). It keeps the collections in a bucket it creates, `groveindex-bench-west`, and uses the token as the bucket's S3 credentials. Each run names what it deploys `groveindex-<name>-<run id>`, and removes both Workers, the server's container and an index of its own when it ends, also after a failure or a cancel. If its last step "Remove the server and its index" did not pass, run the workflow with `remove_only` and that whole name: a container left behind keeps billing.

## Hand-run workflows

`bench/workflows/search-bench.yml` runs the bench's three steps by hand (card texts, relevance, bench) and fails on a missed bar. It is a complete GitHub Actions workflow, run once it is placed under `.github/workflows/`, and reads the secret `AI_GATEWAY_API_KEY`. Five hand-run workflows are installed under `.github/workflows/`: `reranker-bench.yml` scores the [hosted rerankers](#hosted-rerankers), `search-remote.yml` runs the remote-store round trip on Cloudflare R2 (see above), `container-bench.yml` measures the Cloudflare template (see above), `language-bench.yml` runs the [language bench](#language-bench), and `media-bench.yml` runs the media bench once per CLAP dtype and scene threshold in its matrix, with the speech model `whisper-large-v3-turbo`, and fails a run on a missed bar. `media-bench.yml` reads no secrets.
