# Local models

`gidx setup` installs the [local baseline](cli.md#gidx-setup). Each model has a pinned revision and a SHA-256 digest per file. `gidx status --json` reports the installed text model under `baseline.pieces.text` and the cross-encoder under `baseline.pieces.reranker`. Run setup again and rebuild an index created before the text space was added.

## Hardware acceleration

With the default `auto` setting, local models try the ONNX Runtime provider for the machine. Linux x64 uses CUDA (`cuda`), Windows x64 uses DirectML (`dml`) and macOS arm64 uses CoreML (`coreml`). Other platforms use `cpu`. Linux acceleration requires the ONNX Runtime CUDA 12 provider binaries and compatible NVIDIA libraries. This repository's pnpm configuration disables the ONNX Runtime install script that downloads those optional binaries.

If the accelerated provider fails to load or run, GroveIndex warns, retries on CPU and keeps that model on CPU for the rest of its session. Set `GROVEINDEX_DEVICE=cpu` to force CPU or pass `--device cpu` for one command. Use `--device auto` to override the environment setting.

`gidx status --json` and MCP `status` report the last recorded session provider for each model in the models folder under `providers`. Loading a model can fill a missing record but only inference replaces it. A missing observation is `null`. If writing fails, GroveIndex warns that status may be stale and continues inference. Individual operations can still run on CPU. For Parakeet and Silero, an accelerator value such as `coreml (requested, unverified)` means Sherpa accepted the request but may have switched to CPU internally.

## Documents and transcripts

The default text encoder is `Xenova/all-MiniLM-L6-v2` (Apache 2.0). Its [manifest](../src/text-manifest.json) pins the tokenizer, configuration and quantized ONNX weights, 23,685,047 bytes in total. Inference runs locally in Node on Linux x64, macOS arm64 and Windows x64. Only installation needs the [model download hosts](privacy.md).

MiniLM converts words and passages to 384-dimensional unit vectors. Each [passage](documents.md#views) fits in 256 tokens including the title, heading path and special tokens. A search combines the vector ranking with full-text results. The hit carries the original text and anchor, such as the page or time span.

## Reranking

The default local reranker is `Xenova/ms-marco-MiniLM-L-6-v2` (23,856,961 bytes). It scores the query and each candidate passage together, after the document, media and full-text rankings have been combined. [Reranking the first ten hits](concepts.md#how-a-search-ranks) raised mean reciprocal rank on the [document bench](bench.md#document-bars) from 0.7051 to 0.7925. It added an average of 218 ms per query on the test CPU. The reranker runs at query time and stores no vectors.

### Hosted rerankers

A hosted reranker on [Vercel AI Gateway](https://vercel.com/docs/ai-gateway) replaces the local one when you name it:

| Name     | Model                    | Data retention                            |
| -------- | ------------------------ | ----------------------------------------- |
| `jev`    | `typesafe-ai/jev-1.16.0` | Zero by default                           |
| `voyage` | `voyage/rerank-3`        | The provider's own terms; must be allowed |

```sh
export AI_GATEWAY_API_KEY=...
gidx find "when does the lease end" --reranker jev
gidx find "when does the lease end" --reranker voyage --allow-retention
```

On the 200 questions of the [document bench](bench.md#document-bars), a library of 19 documents:

| Reranker | MRR    | Right document and place first | First hit's passage answers | Cost of 1,000 searches |
| -------- | ------ | ------------------------------ | --------------------------- | ---------------------- |
| None     | 0.7026 | 45.0%                          | 31.0%                       |                        |
| `jev`    | 0.9561 | 86.0%                          | 75.0%                       | $0.22                  |
| `voyage` | 0.9607 | 89.0%                          | 77.5%                       | $0.45                  |

Each words search sends the query and up to 80 passages to the gateway and is billed to your key. In the library, pass `hostedReranker("jev")` as `reranker`; it needs the `ai` and `@ai-sdk/gateway` packages.

A result names the service in `reranked.by`. When it fails or takes more than five seconds, `reranked.error` says so and the hits keep the order they had without it.

## Images, sound and speech

SigLIP 2 matches images to words and example images. CLAP matches sound to words. Parakeet, or Whisper when you choose it, transcribes speech into time-anchored passages for MiniLM. A words query can search all these spaces in one request.

In the [library](library.md#embedders-and-transcribers), pass `loadSiglip2`'s result as `embedder` and add the results of `loadTextModel` and `loadClap` to `spaces`. Pass `await loadReranker(modelsDir)` as the `reranker` option. Hosted spaces remain optional.

## Languages other than English

MiniLM and the default reranker are for English. Choose the settings before you load documents, because changing the text model means a rebuild:

| Texts in                                      | Settings                                                                                                                                                                                                                                            |
| --------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| English                                       | The defaults                                                                                                                                                                                                                                        |
| Another language, or several, on this machine | A multilingual text model on a [local model server](hosted.md#local-model-servers), such as `--text-url http://127.0.0.1:11434/v1 --text-model qwen3-embedding:0.6b`, with `--reranker none`                                                        |
| Another language, or several, on a server     | `GROVEINDEX_EMBEDDER=cloudflare/qwen/qwen3-embedding-0.6b` with its [key and gateway](deploy.md#choose-an-embedder). A hosted embedder turns the default reranker off                                                                               |
| Another language, with the default models     | `--reranker none`, or `GROVEINDEX_RERANKER=none` on a server, and `mode: "keyword"` in each search, in the [library](library.md#find), over HTTP or in MCP. `gidx find` has no such option. It finds nothing across languages but names and numbers |

For questions in one language about documents in another, use a multilingual model and `mode: "vector"`.

The [language bench](bench.md#language-bench) gives the reasons. Each score is the mean reciprocal rank of the right passage, 1 being always first, over the same 900 questions in each language:

| Language | Default search | Keyword only, no reranker | Multilingual model, no reranker | Multilingual model, default reranker |
| -------- | -------------: | ------------------------: | ------------------------------: | -----------------------------------: |
| English  |           0.96 |                      0.91 |                            0.95 |                                 0.97 |
| Spanish  |           0.73 |                      0.83 |                            0.91 |                                 0.80 |
| German   |           0.74 |                      0.81 |                            0.89 |                                 0.76 |
| Japanese |           0.23 |                      0.78 |                            0.90 |                                 0.39 |
| Chinese  |           0.32 |                      0.88 |                            0.93 |                                 0.44 |
| Arabic   |           0.16 |                      0.69 |                            0.83 |                                 0.29 |
| Hindi    |           0.20 |                      0.67 |                            0.81 |                                 0.34 |

The multilingual model there is `multilingual-e5-small`, which `gidx setup` does not install. The Qwen models have no scores yet. Arabic and Hindi stay the weakest, also with a multilingual model.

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
