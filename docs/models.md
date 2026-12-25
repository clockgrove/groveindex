# Local models

`gidx setup` installs the [local baseline](cli.md#gidx-setup). Each model has a pinned revision and a SHA-256 digest per file. `gidx status --json` reports the installed text model under `baseline.pieces.text` and the cross-encoder under `baseline.pieces.reranker`. Run setup again and rebuild an index created before the text space was added.

## Hardware acceleration

With the default `auto` setting, local models try the ONNX Runtime provider for the machine. Linux x64 uses CUDA (`cuda`), Windows x64 uses DirectML (`dml`) and macOS arm64 uses CoreML (`coreml`). Other platforms use `cpu`. Linux acceleration requires the ONNX Runtime CUDA provider binaries and the NVIDIA libraries they load, such as `libcublasLt.so.13`. GroveIndex looks for those libraries before it loads a model: without them it uses the CPU, and says so in one line on a machine that has an NVIDIA driver, or where `auto` was set by hand with `--device` or `GROVEINDEX_DEVICE`. This repository's pnpm configuration disables the ONNX Runtime install script that downloads those optional binaries.

If the accelerated provider fails to load or run, GroveIndex warns, retries on CPU and keeps that model on CPU for the rest of its session. Set `GROVEINDEX_DEVICE=cpu` to force CPU or pass `--device cpu` for one command. Use `--device auto` to override the environment setting.

`gidx status --json` and MCP `status` report the last recorded session provider for each model in the models folder under `providers`. Loading a model can fill a missing record but only inference replaces it. A missing observation is `null`. If writing fails, GroveIndex warns that status may be stale and continues inference. Individual operations can still run on CPU. For Parakeet and Silero, an accelerator value such as `coreml (requested, unverified)` means Sherpa accepted the request but may have switched to CPU internally.

## Documents and transcripts

The default text encoder is [`hotchpotch/bekko-embedding-v1-a25m`](https://huggingface.co/hotchpotch/bekko-embedding-v1-a25m) by Yuichi Tateno (MIT), made from `jhu-clsp/mmBERT-small` (MIT). It reads more than 100 languages and needs no prefix. Its [manifest](../src/text-manifest.json) pins the tokenizer, the configuration and the author's own ONNX file, 233,712,076 bytes in total. That file keeps the word table in 8 bits and the rest in 32. Inference runs locally in Node on Linux x64, macOS arm64 and Windows x64. Only installation needs the [model download hosts](privacy.md).

Bekko converts words and passages to 384-dimensional unit vectors. Each [passage](documents.md#views) fits in 256 tokens including the title, heading path and special tokens. A search combines the vector ranking with full-text results. The hit carries the original text and anchor, such as the page or time span.

## Reranking

A reranker reads the query beside each candidate passage, after the document, media and full-text rankings have been combined. A search uses none unless you name one: `--reranker bundled`, or a hosted one below.

The local one is `Xenova/ms-marco-MiniLM-L-6-v2` (23,856,961 bytes), for English. It reads three passages of each of the first ten documents, picks each document's passage, and [counts as much as the search's own order](concepts.md#how-a-search-ranks). It stores no vectors.

Use it for long documents in English, where it finds the place that answers. On [1,095 Wikipedia articles](bench.md#local-rerankers-on-a-larger-library) with the vectors of `all-MiniLM-L6-v2`, it put the right passage first for 37.9% of 311 questions, against 30.9% without it, and the right document first for 93.6% against 94.9%.

On short files it gains nothing: for 159 questions about 35 files, with the default text model, it put the right document first for 78.6%, against 80.5% without it, and the right place for 71.1% against 71.7%.

Leave it off when:

- the documents or questions are not in English;
- every search must be quick: on one processor it adds 0.4 to 1.2 seconds to a search, depending on the processor.

It is refused beside a hosted embedder or space, where it does harm. With the vectors of OpenAI's `text-embedding-3-large`, on 159 questions about 35 files, it would put the right document first for 84.9%, against 91.2% without it.

### Hosted rerankers

Name a hosted reranker as `<route>/<vendor>/<model>`. The routes are `gateway` (Vercel AI Gateway), `openrouter` and `cloudflare` (Cloudflare AI Gateway).

These have their settings built in:

| Name                                          | Data retention                            | US dollars per million tokens                                                     |
| --------------------------------------------- | ----------------------------------------- | --------------------------------------------------------------------------------- |
| `gateway/typesafe-ai/jev-1.16.0`              | Zero by default                           | Reported with each request                                                        |
| `gateway/voyage/rerank-3`                     | The provider's own terms; must be allowed | Reported with each request                                                        |
| `openrouter/typesafe/jev-1.16`                | Zero by default                           | [0.042](https://docs.typesafe.ai/models.md); 0.021 through December 31, 2026      |
| `openrouter/mongodb/rerank-3` (Voyage's)      | The provider's own terms; must be allowed | [0.05](https://openrouter.ai/mongodb/rerank-3)                                    |
| `openrouter/mongodb/rerank-3-lite` (Voyage's) | The provider's own terms; must be allowed | [0.02](https://openrouter.ai/mongodb/rerank-3-lite)                               |
| `openrouter/cohere/rerank-5-pro`              | Zero by default                           | [0.05](https://openrouter.ai/cohere/rerank-5-pro)                                 |
| `openrouter/cohere/rerank-5-fast`             | Zero by default                           | [0.02](https://openrouter.ai/cohere/rerank-5-fast)                                |
| `cloudflare/typesafe/jev` (1.13)              | The provider's own terms; must be allowed | [0.042](https://developers.cloudflare.com/ai/models/typesafe/jev/)                |
| `cloudflare/typesafe/jev-1.14.0`              | The provider's own terms; must be allowed | [0.042](https://docs.typesafe.ai/models.md)                                       |
| `cloudflare/@cf/baai/bge-reranker-base`       | Zero by default                           | [0.00311](https://developers.cloudflare.com/workers-ai/models/bge-reranker-base/) |

```sh
export AI_GATEWAY_API_KEY=...
gidx find "when does the lease end" --reranker gateway/typesafe-ai/jev-1.16.0
gidx find "when does the lease end" --reranker gateway/voyage/rerank-3 --allow-retention

export OPENROUTER_API_KEY=...
gidx find "when does the lease end" --reranker openrouter/cohere/rerank-5-pro

export CLOUDFLARE_API_TOKEN=... CLOUDFLARE_ACCOUNT_ID=... CLOUDFLARE_GATEWAY_ID=...
gidx find "when does the lease end" --reranker cloudflare/typesafe/jev --allow-retention
```

Any other reranking model of a route is taken by its name there, such as `openrouter/qwen/qwen3-reranker-8b`, and we have not scored it. On `cloudflare` that is any reranker Cloudflare hosts itself, as `cloudflare/@cf/<vendor>/<model>`. The route chooses its provider. It is asked for zero data retention too: if no provider of the model offers that, or the route does not know the model, the search keeps its own order and its result says `reranked.error`. A model that answers questions instead of ranking, as Jev does, must be one in the table.

The `openrouter` route sends a request for a model in the table to its one provider, with no fallback. OpenRouter lists [no zero-retention endpoint](https://openrouter.ai/api/v1/endpoints/zdr) for Voyage's models.

On the `cloudflare` route:

- The token needs the [AI Gateway Run permission](https://developers.cloudflare.com/ai-gateway/usage/rest-api/#authentication).
- The gateway's credits pay for Jev, unless it holds your own TypeSafe key.
- Cloudflare lists zero retention for Jev, but a request cannot ask for it, so you must allow retention.
- Jev takes 32,000 tokens in one request there. The passages of a search go in as many requests as it takes, all at once and none cut. Each request is billed.
- `bge-reranker-base` reads the first 512 tokens of the query and a passage together.
- Cloudflare reports the tokens a request used, not its price.
- The two Jev models have not been scored.

On the 200 questions of the [document bench](bench.md#document-bars), a library of 19 documents:

| Reranker                           | MRR    | Right document and place first | First hit's passage answers | First hit's text answers at 8,000 characters | Cost of 1,000 searches |
| ---------------------------------- | ------ | ------------------------------ | --------------------------- | -------------------------------------------- | ---------------------- |
| None                               | 0.7037 | 45.5%                          |                             |                                              |                        |
| Local (`ms-marco-MiniLM-L-6-v2`)   | 0.8046 | 63.0%                          | 48.5%                       | 70.0%                                        |                        |
| `gateway/typesafe-ai/jev-1.16.0`   | 0.9563 | 88.0%                          | 77.5%                       | 89.5%                                        | $0.23                  |
| `gateway/voyage/rerank-3`          | 0.9611 | 89.0%                          | 78.5%                       | 91.0%                                        | $0.48                  |
| `openrouter/typesafe/jev-1.16`     | 0.9473 | 84.5%                          | 76.0%                       | 89.5%                                        | $0.23                  |
| `openrouter/mongodb/rerank-3`      | 0.9611 | 89.0%                          | 78.5%                       | 90.5%                                        | $0.48                  |
| `openrouter/mongodb/rerank-3-lite` | 0.9492 | 87.5%                          | 77.0%                       | 89.0%                                        | $0.19                  |
| `openrouter/cohere/rerank-5-pro`   | 0.9556 | 88.0%                          | 78.0%                       | 90.0%                                        | $0.46                  |
| `openrouter/cohere/rerank-5-fast`  | 0.9477 | 85.0%                          | 74.0%                       | 89.5%                                        | $0.20                  |

- These scores were all taken with the text index as it was before it learned to divide [Chinese, Japanese and Thai](concepts.md) into words. With the index as it is now, the local reranker's MRR is 0.7967 and its right document and place first 63.0%; the hosted ones have not been scored on it.
- The hosted ones were scored on each passage alone. They now read it as plain text after its title and headings. That took `openrouter/mongodb/rerank-3-lite` from an MRR of 0.9457 to 0.9626 and from 86.5% to 88.0% right document and place first, for no more tokens; three questions of 200 are too few to prove the gain.
- Hosted rerankers read up to four passages of each of the first 20 documents. The local score is for a single passage of each of the first ten.
- `cloudflare/@cf/baai/bge-reranker-base` had an MRR of 0.8155 and the right document and place first for 64.5%: too close to the local reranker to be worth a call over the network for documents in English.

Each words search sends the query and up to 80 passages, with their titles and headings, to the route and is billed to your key. In the library, pass `hostedReranker("gateway/typesafe-ai/jev-1.16.0")` as `reranker`. The `gateway` route needs the `ai` and `@ai-sdk/gateway` packages and `openrouter` needs `@openrouter/sdk`; `cloudflare` needs no package.

A result names the service in `reranked.by`. When it fails or takes more than five seconds, `reranked.error` says so and the hits keep the order they had without it.

## Images, sound and speech

SigLIP 2 matches images to words and example images. CLAP matches sound to words. Parakeet, or Whisper when you choose it, transcribes speech into time-anchored passages for Bekko. A words query can search all these spaces in one request.

In the [library](library.md#embedders-and-transcribers), pass `loadSiglip2`'s result as `embedder` and add the results of `loadTextModel` and `loadClap` to `spaces`. Hosted spaces remain optional.

## Languages other than English

The default text model finds texts in more than 100 languages, and questions in one language about documents in another. The local reranker reads English only and lowers the scores of every other language, so leave it off for them. `openrouter/cohere/rerank-5-pro` and `openrouter/cohere/rerank-5-fast` read more than 100 languages, by their maker's account; they have no scores here in other languages than English.

Changing the text model means a rebuild. The [language bench](bench.md#language-bench) has the scores.

## The language of recordings

Recordings are taken to be in English by default. The default speech model, Parakeet TDT 0.6B v3 (`parakeet-tdt-0.6b-v3`, 0.7 GB), also covers [24 other European languages](https://github.com/clockgrove/groveconvert/blob/main/docs/media.md#speech-models). For any other language, such as Japanese or Arabic, choose Whisper (`whisper-large-v3-turbo`, 3.0 GB), which detects each recording's language:

```sh
gidx setup --speech whisper-large-v3-turbo
```

`gidx setup` lists each speech model with its size and languages, and `gidx status` names the one in use. On a server, set `GROVEINDEX_SPEECH=whisper-large-v3-turbo` and restart it. The full container image already holds both models.

Parakeet writes wrong words for a language it does not know. It usually notices, and then GroveIndex leaves the words out of the index and reports the recording: `gidx index` indexes it by its sound, name and fields and lists it as not fully read, while `gidx put` and a job refuse it with `unsupported_media`. A short recording, or one that mixes languages, can go unnoticed.

After you change the speech model or the collection's `--language`, the recordings already indexed are out of date, and `gidx status` counts them:

- In a folder or a feed, the next `gidx index` hears them again. Nothing else is read again.
- Recordings you pushed are listed by id. GroveIndex keeps no copy of a pushed file, so put them again.
