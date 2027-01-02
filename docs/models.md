# Local models

Which models run on your machine, what each is for, and when to choose another: a reranker, a speech model for other languages, or the CPU in place of an accelerator.

```sh
gidx setup     # installs the baseline with the chosen speech model
gidx status    # says which are installed, and which processor each last ran on
```

| Model | What it does | Vectors | Size | Licence |
| --- | --- | --- | --- | --- |
| SigLIP 2 (`siglip2-base`) | Matches images to words and to example images | 768 | 690 MB | Apache 2.0 |
| Bekko (`bekko-embedding-v1-a25m`) | Finds [document and transcript passages](#documents-and-transcripts) by meaning, in more than 100 languages | 384 | 234 MB | MIT |
| CLAP (`clap-htsat-unfused`) | Matches sound to words and to example recordings | 512 | 246 MB | Apache 2.0 |
| Cohere Transcribe 2.0 Nano, the default [speech model](#the-language-of-recordings) | Transcribes 14 languages on the CPU | none | 547 MB | Apache-2.0 |
| Parakeet TDT 0.6B v3, when chosen | Transcribes 25 European languages | none | 673 MB | CC BY 4.0 |
| Whisper large-v3-turbo, when chosen | Transcribes other languages | none | 3.0 GB | MIT |
| MiniLM cross-encoder, [only when named](#reranking) | Reranks the first hits of a words search, in English | none | 24 MB | Apache 2.0 |

Parakeet's size includes Silero VAD (MIT), which cuts audio into speech spans first. [BGE base en v1.5](hosted.md#words-embedded-on-the-server) (MIT, 111 MB) is one more, for a server on Cloudflare that embeds its documents with Workers AI.

Parakeet TDT 0.6B v3 by NVIDIA, licensed under [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/); int8 ONNX export by the k2-fsa sherpa-onnx project.

Each model has a pinned revision and a SHA-256 digest per file, and [`gidx setup`](cli.md#gidx-setup) lists the exact bytes and download hosts. `gidx status --json` reports each installed piece under `baseline.pieces`. To embed with a paid service or your own model server instead, see [Hosted embedders](hosted.md).

## Hardware acceleration

On Windows x64, GroveIndex preloads the `onnxruntime.dll` bundled with `onnxruntime-node` so Windows uses it in place of the copy in `System32`.

All three speech models work on the CPU. Nano always runs there, even with `--device auto`. On Linux x64, a local `gidx find` without an example file embeds the query on the CPU to avoid CUDA startup unless you set `--device` or `GROVEINDEX_DEVICE`. A local reranker still uses the selected device and can start CUDA. With the default `auto` setting, models that support acceleration try the ONNX Runtime provider for the machine. Linux x64 uses CUDA (`cuda`), Windows x64 uses DirectML (`dml`) and macOS arm64 uses CoreML (`coreml`). Other platforms use `cpu`. Linux acceleration requires the ONNX Runtime CUDA provider binaries and the NVIDIA libraries they load, such as `libcublasLt.so.13`. GroveIndex looks for those libraries before it loads a model: without them it uses the CPU, and says so in one line on a machine that has an NVIDIA driver, or where `auto` was set by hand with `--device` or `GROVEINDEX_DEVICE`. This repository's pnpm configuration disables the ONNX Runtime install script that downloads those optional binaries.

On Linux x64 with a working NVIDIA card, `gidx setup` automatically downloads about 484 MB for text and 408 MB more for pictures and sounds. These NVIDIA packages come from `files.pythonhosted.org` under `LicenseRef-NVIDIA-Proprietary`. `npm install` brings ONNX Runtime's CUDA provider. Where install scripts are off, setup downloads it from `api.nuget.org` (229 MB). The text libraries take about 950 MB on disk plus a copy of the installed runtime. The extra download is cuDNN 9.29.0.40 by byte ranges (498 MB for the whole wheel, 766 MB on disk). Use `gidx setup --no-cuda` to skip both downloads. Setup checks SHA-256 digests and fetches only missing or damaged files.

GroveIndex tries the system provider first. Setup needs no writable package directory. It stores only what the system lacks in `cuda/1.31.1` under the models folder. The process that runs the models must also be able to load the system libraries that setup found. If setup found them through `LD_LIBRARY_PATH`, give the model process (including an MCP server) the same library path or run `gidx setup` again in its environment.

Setup reuses files from earlier runtime folders when their SHA-256 digests match. If cuDNN fails to download, text models can use the card and the next setup retries only the missing files. Run `gidx setup` again if the runtime changes. If downloads fail, affected models use the CPU. On machines with a card, `gidx status` lists the optional `baseline.pieces.cuda`. Missing GPU files leave `baseline.ready` unchanged.

In an app, `await setupBaseline({ modelsDir })` installs the baseline. Pass `cuda: false` here or to the MCP `setup` tool to skip GPU downloads. For GPU files alone, call `await installCuda({ modelsDir, onProgress })` before importing Transformers. Pass `media: false` for text models and rerankers alone. Check `await probeCuda(modelsDir)` for `available` and a `source` or failure `reason` without opening a model. Start a fresh process if a different runtime is already loaded.

GroveIndex uses system cuDNN when available. Otherwise it verifies all seven files before opening any by absolute path and keeps them loaded so cuDNN can find them by name. If one is missing, pictures and sounds use the CPU and a warning names the file. The `media` flag from `probeCuda(modelsDir)` and `cudaMedia` in `gidx status --json` report whether CUDA can run pictures and sounds, including with system libraries. With the CPU selected, `cudaMedia` is false. Without a local SigLIP 2 or CLAP space, `cudaMedia` reports true only for cuDNN already loaded by GroveIndex for this models folder.

**Sharing the folder.** Another package can reuse `<modelsDir>/cuda/1.31.1/`. Use the same `--models` or `GROVEINDEX_MODELS` location, by default `<state>/models` (normally `~/.cache/groveindex/models` on Linux). When the system provides no CUDA libraries, setup installs the six files in [cudaPackages](../src/cuda-files.ts) and the seven in `cudnnPackage` at their pinned sizes and SHA-256 digests, plus `libonnxruntime.so.1` identical to the runtime in `onnxruntime-node` 1.31.1. A shared folder may contain fewer files. Ignore staging directories. Run `gidx setup` in the receiving process’s environment to fill any gaps its system libraries leave.

GroveConvert chooses the device for Whisper. Optional CUDA acceleration for Whisper uses cuDNN. GroveIndex loads the copy in the models folder only when checking or using CUDA for pictures and sounds. For reliable CUDA use with Whisper, install cuDNN on the system. If Whisper cannot find cuDNN with the models folder’s CUDA libraries, it prints a one-line warning and falls back to the CPU.

Only Parakeet and its Silero VAD need `sherpa-onnx-node`. In `gidx status --json`, `cuda` is true when the models folder contains the private runtime and provider files and each base CUDA dependency is either in that folder or loadable from the system by the status process. Check `providers` for actual model use.

If the accelerated provider fails to load or run, GroveIndex warns, retries on CPU and keeps that model on CPU for the rest of its session. Set `GROVEINDEX_DEVICE=cpu` to force CPU or pass `--device cpu` for one command. Use `--device auto` to override the environment setting.

`gidx status --json` and MCP `status` report the last recorded session provider for each model in the models folder under `providers`. After Nano runs, `providers.cohere` reads `cpu`. Loading a model can fill a missing record but only inference replaces it. A missing observation is `null`. If writing fails, GroveIndex warns that status may be stale and continues inference. Individual operations can still run on CPU. For Parakeet and Silero, an accelerator value such as `coreml (requested, unverified)` means Sherpa accepted the request but may have switched to CPU internally.

## Documents and transcripts

The default text encoder is [`hotchpotch/bekko-embedding-v1-a25m`](https://huggingface.co/hotchpotch/bekko-embedding-v1-a25m) by Yuichi Tateno (MIT), made from `jhu-clsp/mmBERT-small` (MIT). It reads more than 100 languages and needs no prefix. Its [manifest](../src/text-manifest.json) pins the tokenizer, the configuration and the author's own ONNX file, 233,712,076 bytes in total. That file keeps the word table in 8 bits and the rest in 32. Inference runs locally in Node on Linux x64, macOS arm64 and Windows x64. Only installation needs the [model download hosts](privacy.md).

Bekko converts words and passages to 384-dimensional unit vectors. Each [passage](documents.md#views) fits in 256 tokens including the title, heading path and special tokens. A search combines the vector ranking with full-text results. The hit carries the original text and anchor, such as the page or time span.

## Reranking

A reranker reads the query beside each candidate passage, after the document, media and full-text rankings have been combined. Local `gidx mcp` can select ModernBERT automatically on Linux x64. With the standard installation, `gidx find`, `gidx serve` and the library leave reranking off unless you choose it. Choose bundled MiniLM, ModernBERT or a hosted reranker.

### Bundled MiniLM

The bundled model is `Xenova/ms-marco-MiniLM-L-6-v2` (23,856,961 bytes), for English. It reads three passages of each of the first ten documents, picks each document's passage, and [counts as much as the search's own order](concepts.md#how-a-search-ranks). It stores no vectors.

Use it for long documents in English, where it finds the place that answers. On [1,095 Wikipedia articles](bench.md#local-rerankers-on-a-larger-library) with the vectors of `all-MiniLM-L6-v2`, it put the right passage first for 37.9% of 311 questions, against 30.9% without it, and the right document first for 93.6% against 94.9%.

On short files it gains nothing: for 159 questions about 35 files, with the default text model, it put the right document first for 78.6%, against 80.5% without it, and the right place for 71.1% against 71.7%.

In three searches with GroveIndex 1.1.0 on one processor (Cloudflare `standard-2`), the local reranker took 0.9 to 1.2 seconds of the 1.1 to 1.4 seconds each search took.

Leave it off when:

- the documents or questions are not in English;
- every search must be quick: on one processor it adds 0.4 to 1.2 seconds to a search, depending on the processor.

It is refused beside a hosted embedder or space, where it does harm. With the vectors of OpenAI's `text-embedding-3-large`, on 159 questions about 35 files, it would put the right document first for 84.9%, against 91.2% without it.

### ModernBERT

Choose [Alibaba-NLP/gte-reranker-modernbert-base](https://huggingface.co/Alibaba-NLP/gte-reranker-modernbert-base) (Apache-2.0) for questions about long conversations when you have a graphics card. On 86 such questions it put a right passage first 63 times, up from 40 without reranking. On a processor a search takes seconds, about nine for 45 texts on four busy cores.

```sh
gidx setup --reranker gte-reranker-modernbert-base
gidx find "when does the lease end" --reranker gte-reranker-modernbert-base
```

On Linux x64, when `gidx setup` installs or reuses CUDA, it also downloads the 16-bit ModernBERT weights from Hugging Face (300 MB). `gidx setup --no-rerank` skips that download and disables automatic use in this models folder, even on later runs. It keeps any files already installed. Use `gidx setup --rerank` to resume. Either `--no-cuda` or `--no-local-models` skips the extra download for that run.

With the default local models, `gidx mcp` loads ModernBERT in the background. It reads up to three passages with headings from each of the first ten documents and blends its ranking with the original order. Searches keep their original order until the model is ready. Setup leaves the memory check to MCP because other programs can change how much is free. The model needs about 1.2 GB of card memory. MCP loads the local word, picture and sound encoders first, then tries a CUDA warm-up with the remaining memory. A search keeps its initial ranking across pages even if ModernBERT becomes ready or stops between calls. If loading or scoring fails, including when memory runs out, it releases the model and continues without reranking until restart. Automatic selection never retries on the CPU.

Use `gidx mcp --reranker none` for one session. An explicit choice takes precedence, including a hosted reranker. Hosted embedders get no automatic reranker. The setup command above installs ModernBERT alone for the selected device. Explicit ModernBERT use allows CPU fallback with full precision (599 MB, about 2.2 GB on DirectML). Run that setup command with `--device cpu` if the full-precision file is missing.

**Measured on an RTX 2060 SUPER with GroveIndex 1.9.1.** Reranking added 115 ms per search on the 335-question document bench. Mean reciprocal rank rose from 0.9209 to 0.9347 (gain 0.014, 95% interval 0.003 to 0.026). MiniLM scored 0.9082. Results improved on 21 questions and worsened on six. Paraphrased questions gained most, from 0.772 to 0.811. The right document and place came first 81.2% of the time, up from 79.7%.

On 623 Wikipedia questions the right article came first about as often (93.3% versus 93.6%, difference interval −1.6 to +1.0 percentage points). The right passage came first 42.9% of the time versus 35.6% (gain 7.2 points, interval 3.9 to 10.8). Reading four passages each from 20 documents gained less than another point. Dropping the blend put the right article first less often.

In the library, pass `GTE_RERANKER_MANIFEST` to `setupModel` and `loadReranker`. The latter reads up to 256 tokens per text after the query. Its third argument accepts `{ maxTextTokens: 512 }` or any integer limit from 1 to 512. Read `reranker.provider` for the active provider. After `await reranker.dispose()`, the next call reloads the model.

### Hosted rerankers

Name a hosted reranker as `<route>/<vendor>/<model>`. The routes are `gateway` (Vercel AI Gateway), `openrouter` and `cloudflare` (Cloudflare AI Gateway).

These have their settings built in:

| Name | Data retention | US dollars per million tokens |
| --- | --- | --- |
| `gateway/typesafe-ai/jev-1.16.0` | Zero by default | Reported with each request |
| `gateway/voyage/rerank-3` | The provider's own terms; must be allowed | Reported with each request |
| `openrouter/typesafe/jev-1.16` | Zero by default | [0.042](https://docs.typesafe.ai/models.md); 0.021 through December 31, 2026 |
| `openrouter/mongodb/rerank-3` (Voyage's) | The provider's own terms; must be allowed | [0.05](https://openrouter.ai/mongodb/rerank-3) |
| `openrouter/mongodb/rerank-3-lite` (Voyage's) | The provider's own terms; must be allowed | [0.02](https://openrouter.ai/mongodb/rerank-3-lite) |
| `openrouter/cohere/rerank-5-pro` | Zero by default | [0.05](https://openrouter.ai/cohere/rerank-5-pro) |
| `openrouter/cohere/rerank-5-fast` | Zero by default | [0.02](https://openrouter.ai/cohere/rerank-5-fast) |
| `cloudflare/typesafe/jev` (1.13) | The provider's own terms; must be allowed | [0.042](https://developers.cloudflare.com/ai/models/typesafe/jev/) |
| `cloudflare/typesafe/jev-1.14.0` | The provider's own terms; must be allowed | [0.042](https://docs.typesafe.ai/models.md) |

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
- Cloudflare reports the tokens a request used, not its price.

A hosted reranker reads up to four passages of each of the first 20 documents. The [document bench](bench.md#rerankers) has their scores: those of the `gateway` and `cloudflare` routes put the right document and place first for 88% to 93% of its 335 questions, against 80% without a reranker. Nearly all of that is won on questions in other words than the document's.

A words search sends the query and up to 80 passages, with their titles and headings, to the route and is billed to your key. A page past the first 20 documents, a lone passage and `mode: "keyword"` send nothing. In the library, pass `hostedReranker("gateway/typesafe-ai/jev-1.16.0")` as `reranker`. The `gateway` route needs the `ai` and `@ai-sdk/gateway` packages and `openrouter` needs `@openrouter/sdk`; `cloudflare` needs no package.

A result names the service in `reranked.by`. When it fails or takes more than five seconds, `reranked.error` says so and the hits keep the order they had without it.

## Images, sound and speech

SigLIP 2 matches images to words and example images. CLAP matches sound to words. The chosen speech model transcribes speech into time-anchored passages for Bekko. A words query can search all these spaces in one request.

In the [library](library.md#embedders-and-transcribers), pass `loadSiglip2`'s result as `embedder` and add the results of `loadTextModel` and `loadClap` to `spaces`. Hosted spaces remain optional.

## Languages other than English

The default text model finds texts in more than 100 languages, and questions in one language about documents in another. The local reranker reads English only and lowers the scores of every other language, so leave it off for them. `openrouter/cohere/rerank-5-pro` and `openrouter/cohere/rerank-5-fast` read more than 100 languages, by their maker's account; they have no scores here in other languages than English.

Changing the text model means a rebuild. The [language bench](bench.md#language-bench) has the scores.

## The language of recordings

With no recorded choice, `gidx setup` installs Cohere Transcribe 2.0 Nano (`cohere-transcribe-2.0-nano`, 547 MB, Apache-2.0) in 12 files. Nano covers Arabic, German, Greek, English, Spanish, French, Italian, Japanese, Korean, Dutch, Polish, Portuguese, Vietnamese and Chinese. Setup keeps a Parakeet or Whisper choice recorded in `speech.json`. If an earlier setup installed Parakeet without recording a choice, indexing and status use it until you install Nano.

Outside Nano’s 14 languages, Parakeet covers Bulgarian, Croatian, Czech, Danish, Estonian, Finnish, Hungarian, Latvian, Lithuanian, Maltese, Romanian, Russian, Slovak, Slovenian, Swedish and Ukrainian. Choose Whisper for the rest. To switch, run one of these commands.

```sh
gidx setup --speech cohere-transcribe-2.0-nano
gidx setup --speech parakeet-tdt-0.6b-v3
gidx setup --speech whisper-large-v3-turbo
```

`gidx setup` lists each speech model with its size and languages, and `gidx status` names the one in use. On a server, set `GROVEINDEX_SPEECH=whisper-large-v3-turbo` and restart it. The full container image already holds all three models.

When a model reports an unsupported language, GroveIndex leaves the words out of the index and reports the recording. `gidx index` indexes it by its sound, name and fields and lists it as not fully read, while `gidx put` and a job refuse it with `unsupported_media`. A short recording, or one that mixes languages, can go unnoticed.

After you change the speech model or the collection's `--language`, the recordings already indexed are out of date, and `gidx status` counts them:

- In a folder or a feed, the next `gidx index` hears them again. Nothing else is read again.
- Recordings you pushed are listed by id. GroveIndex keeps no copy of a pushed file, so put them again.
