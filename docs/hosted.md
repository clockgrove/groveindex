# Hosted embedders

GroveIndex can send what it indexes to a hosted embedding service, and reads the key only from the environment variable you name.

```sh
export OPENAI_API_KEY=...   # your key, read only from this variable
gidx index ~/documents --embedder openai/openai/text-embedding-3-large --embedder-key-env OPENAI_API_KEY --allow-retention
```

The optional SDK versions shown here are the versions GroveIndex tests. Each peer accepts updates within its caret range, so you can take compatible security fixes.

## Local model servers

For a local index, you can replace the MiniLM passage encoder with a model served by Ollama, LM Studio, vLLM or llama.cpp. The server must accept a batch of strings at `POST /embeddings` relative to its OpenAI-compatible base URL and return one floating-point vector per input. Use the model name shown by the server.

Install the optional OpenAI SDK provider alongside GroveIndex. For example, in a project with GroveIndex installed, start Ollama, then run:

```sh
npm install @ai-sdk/openai@4.0.141
ollama pull qwen3-embedding:4b
npx gidx setup
npx gidx index ~/documents --text-url http://127.0.0.1:11434/v1 --text-model qwen3-embedding:4b
npx gidx find "quarterly budget" --folder ~/documents --text-url http://127.0.0.1:11434/v1 --text-model qwen3-embedding:4b
```

Use the same options whenever you reopen the index. Add `--text-key-env MODEL_SERVER_KEY` if the server requires a bearer key, with the key in that variable. GroveIndex sends document and transcript passages and embeds word queries automatically. SigLIP 2 and CLAP still handle media search, and the default local cross-encoder still reranks hits.

If the server is down, `unavailable` names the endpoint. After changing the URL, model or vector dimension, run `gidx index --rebuild` with the new options. Rebuild manually if the server replaces weights under the same model name and dimension.

Check [what leaves the machine](privacy.md) before using another host. This route needs neither `--allow-retention` nor `--embed-query`. See the [CLI flags](cli.md#global-options) and [library example](library.md#embedders-and-transcribers).

## Choose one

GroveIndex can also embed through a hosted service, a paid embedder that only the caller names. On the command line it is `--embedder <route>/<vendor>/<model>` (for example `openai/openai/text-embedding-3-large`) with exactly one of `--embedder-key-env <NAME>`, the variable that holds its key, and `--embedder-profile <name>`, the AWS profile for a `bedrock` embedder, and optionally `--dimension <n>` and `--region <region>` (required for `bedrock`); a find sends its words to it unless you turn that off (see [What a search sends](#what-a-search-sends)). From TypeScript:

```ts
import { hostedEmbedder } from "@clockgrove/groveindex";

const embedder = hostedEmbedder({
  route: "voyage",
  vendor: "voyage",
  model: "voyage-4",
  key: { keyEnv: "VOYAGE_API_KEY" }, // the variable's name, never the key
  retention: "provider-terms", // required for the direct Voyage route
  dimension: 512, // optional, from the model's allowed dimensions
  region: "us-east-1", // bedrock only, required there
});
await index.find({ words: "red lantern" });
```

## Cloudflare Workers AI

Set the account id, gateway id and API token in your environment. The token needs the [AI Gateway Run permission](https://developers.cloudflare.com/ai-gateway/usage/rest-api/) to run Workers AI through the authenticated gateway. The CLI reads `CLOUDFLARE_ACCOUNT_ID` and `CLOUDFLARE_GATEWAY_ID` and takes the token variable's name from `--embedder-key-env`.

```sh
gidx index ~/documents --embedder cloudflare/qwen/qwen3-embedding-0.6b --embedder-key-env CLOUDFLARE_API_TOKEN
```

Use `--embedder cloudflare/google/embeddinggemma-2 --embedder-key-env CLOUDFLARE_API_TOKEN` to include media. The CLI’s `--space` option sends only text and transcripts, even for EmbeddingGemma 2.

In TypeScript you can name other variables. Omit `accountIdEnv` and `gatewayIdEnv` to use the CLI defaults.

```ts
import { hostedEmbedder } from "@clockgrove/groveindex";

const embedder = hostedEmbedder({
  route: "cloudflare",
  vendor: "google",
  model: "embeddinggemma-2",
  key: { keyEnv: "CLOUDFLARE_API_TOKEN" },
  accountIdEnv: "MY_ACCOUNT_ID",
  gatewayIdEnv: "MY_GATEWAY_ID",
});
```

GroveIndex sends one input per POST, or up to 100 texts for the three `-en-` BGE models, to `https://api.cloudflare.com/client/v4/accounts/<account>/ai/run/@cf/<vendor>/<model>` with `Authorization: Bearer <token>` and `cf-aig-gateway-id: <gateway>`. If the gateway returns HTTP 401, check the token and its AI Gateway Run permission.

Prefix a model below with `cloudflare/` for its GroveIndex id. Each link gives Cloudflare's model details and US dollar rate per million input tokens.

| Vendor/model                                                                                           | Inputs                    | Dimensions                 | Tokens         | USD per million |
| ------------------------------------------------------------------------------------------------------ | ------------------------- | -------------------------- | -------------- | --------------- |
| [baai/bge-small-en-v1.5](https://developers.cloudflare.com/workers-ai/models/bge-small-en-v1.5/)       | text                      | 384                        | 512 maximum    | 0.0202          |
| [baai/bge-base-en-v1.5](https://developers.cloudflare.com/workers-ai/models/bge-base-en-v1.5/)         | text                      | 768                        | 512 maximum    | 0.0666          |
| [baai/bge-large-en-v1.5](https://developers.cloudflare.com/workers-ai/models/bge-large-en-v1.5/)       | text                      | 1024                       | 512 maximum    | 0.204           |
| [baai/bge-m3](https://developers.cloudflare.com/workers-ai/models/bge-m3/)                             | text                      | 1024                       | 60,000 context | 0.0118          |
| [pfnet/plamo-embedding-1b](https://developers.cloudflare.com/workers-ai/models/plamo-embedding-1b/)    | text                      | 2048                       | 4,096 context  | 0.0186          |
| [qwen/qwen3-embedding-0.6b](https://developers.cloudflare.com/workers-ai/models/qwen3-embedding-0.6b/) | text                      | 1024                       | 8,192 context  | 0.0118          |
| [google/embeddinggemma-2](https://developers.cloudflare.com/workers-ai/models/embeddinggemma-2/)       | text, image, audio, video | 768 default, 128, 256, 512 | 8,192 context  | 0.0017          |

Use the per-input maximum where Cloudflare gives one. For example, BGE Base accepts 512 tokens per input even though its context window is 153,600. Cloudflare lists only a context window for BGE-M3. The [BGE-M3 model card](https://huggingface.co/BAAI/bge-m3) gives an 8,192-token sequence length and the vector size. The [Qwen model card](https://huggingface.co/Qwen/Qwen3-Embedding-0.6B) supplies the vector size and [PLaMo's](https://huggingface.co/pfnet/plamo-embedding-1b) supplies both size and context.

Workers AI can silently truncate long Qwen inputs. Before sending any request, `embedTexts()` checks every text against the model's catalog limit (`contextTokens`). The CLI and library count tokens locally with the model's bundled tokenizer. No download is needed. In the library, you can override this check's token counter by passing `countTokens`. If any text exceeds the limit, the whole call fails with `invalid_input`. The same error covers a context limit rejection from EmbeddingGemma 2 (Cloudflare code 8007).

EmbeddingGemma 2 counts media against the same token budget as text. Cloudflare gives approximate media token counts. `pending()` reports `"unknown"` when the exact token count is unavailable, including for media. The bundled tokenizers only check input limits. For text, pass the model's tokenizer as `countTokens` to price a sync before sending it.

The English BGE models are read at their first token (`"pooling": "cls"`), as their authors do.

### OpenAI and Google models through the gateway

The `cloudflare` route also sends OpenAI's and Google's own embedding models through your gateway:

| Vendor/model                  | Inputs                    | Dimensions              | Address after `https://gateway.ai.cloudflare.com/v1/<account>/<gateway>/` |
| ----------------------------- | ------------------------- | ----------------------- | ------------------------------------------------------------------------- |
| openai/text-embedding-3-large | text                      | 3072 default, 256, 1024 | `openai`                                                                  |
| google/gemini-embedding-2     | text, image, audio, video | 3072 default, 768, 1536 | `google-ai-studio`                                                        |

```sh
gidx index ~/documents --embedder cloudflare/openai/text-embedding-3-large --embedder-key-env CLOUDFLARE_API_TOKEN --allow-retention
```

Store your OpenAI or Google key in the gateway under [Provider Keys](https://developers.cloudflare.com/ai-gateway/configuration/bring-your-own-keys/), with the alias `default`. GroveIndex sends only the Cloudflare token, as `cf-aig-authorization`, and the gateway adds the stored key. Without a stored key, Cloudflare [bills your AI Gateway credits](https://developers.cloudflare.com/ai-gateway/features/unified-billing/#credential-precedence) where it can. To rule that out, turn on **Require provider credentials** in the gateway's settings.

The vendor receives the inputs under its own terms, so these models need `retention: "provider-terms"` (`--allow-retention`) and fail as `invalid_input` without it. They run on the same packages as the [`openai` and `google` routes](#packages-and-models). If the gateway refuses a request, the error carries its message, and its code in `details.code`.

### Words embedded on the server

With `cloudflare/baai/bge-base-en-v1.5`, Cloudflare embeds the documents and the server embeds the words of a search itself, with its own copy of the same model. A search then waits for no other service, and its words go nowhere and cost nothing, so `embedQuery: false` and `--no-embed-words` do not concern them. `describe` shows it as `localQueries: true`. The stored vectors are the same with and without the copy.

The server images hold the copy, 111 MB, and load it only for this embedder. Without the image, the words go to Cloudflare like the documents.

**This model is for English only.** It reads at most 512 tokens of a passage. For other languages, choose `cloudflare/qwen/qwen3-embedding-0.6b` before you load documents: changing the embedder means a rebuild. It embeds the words of each search at Cloudflare, which adds a call to the search. [Full text](concepts.md) is set up for English too, and does not divide Chinese, Japanese or Thai into words, so there a search relies on the embedder. For recordings, also set [the speech model](models.md#the-language-of-recordings).

## Bedrock

A `bedrock` embedder takes a Bedrock API key from a variable, or on `bedrock` only a profile of the AWS shared config and credentials files, signed with SigV4. The region is required:

```ts
const bedrock = hostedEmbedder({
  route: "bedrock",
  retention: "provider-terms",
  vendor: "amazon",
  model: "amazon.nova-2-multimodal-embeddings-v1:0",
  key: { profile: "work" }, // or { keyEnv: "BEDROCK_API_KEY" }
  region: "us-east-1",
  dimension: 1024, // 3072 by default
});
```

The model on `bedrock` (vendor `amazon`) is `amazon.nova-2-multimodal-embeddings-v1:0`: text, images, documents, audio and video; 3072 by default, or 1024, 384 or 256.

Any other dimension fails as `invalid_input` before any request. The client is given the region, the endpoint (the `baseUrl` when given, else `bedrock-runtime.<region>.amazonaws.com`) and the retry settings explicitly, so the SDK's default credential chain, `AWS_BEARER_TOKEN_BEDROCK`, `AWS_ACCESS_KEY_ID`, `AWS_PROFILE`, `AWS_REGION` and the endpoint variables are never used. `describe()` shows `hosted.keyEnv` or `hosted.profile`, never a credential. Nova reads images as PNG, JPEG, GIF or WebP, audio as MP3, WAV or OGG, and video as MP4, MOV, MKV, WebM, FLV, MPEG, WMV or 3GP, from the bytes; another format fails as `invalid_input`. Video is embedded with its audio and picture combined. Documents are not a view kind GroveIndex indexes on its own (they become text views); a hosted embedder whose model takes documents offers `embedDocuments(pages)` for page images, and `hosted.inputs` lists `document`. Nova 2 is priced from https://aws.amazon.com/bedrock/pricing/ (on-demand, US East): $0.135 per 1M text tokens, $0.00006 per image, $0.0006 per document page image, $0.00014 per second of audio and $0.0007 per second of video.

## A hosted space beside the local one

To search long text and transcripts by meaning while images stay in the local space, keep the local `embedder` and add the hosted one to `spaces`: `spaces: [hostedEmbedder({ route: "cloudflare", vendor: "qwen", model: "qwen3-embedding-0.6b", key: { keyEnv: "CLOUDFLARE_API_TOKEN" } })]`, or `--space cloudflare/qwen/qwen3-embedding-0.6b --space-key-env CLOUDFLARE_API_TOKEN`. It gets `text` and `transcript` views and each document's text; a find by words ranks them beside full text and images. `status({ checkDrift: true })` or `gidx status --check-drift` embeds a stored canary text again and reports each hosted space's cosine to the first, `null` when none is stored yet.

## Ids, errors and prices

Its id is `<route>/<vendor>/<model>`, and its revision holds the model's version, the dimension and the dtype. A find embeds its words in a hosted space like any other; an example image's vector is found by its content hash unless `embedQuery: true` is passed. A variable that is unset or empty fails as `credential_missing`, and so does a key the service rejects, with `details.status` and a hint that names the variable; other failures of the service are `remote_failed`, with `details.status` when it answered; a 429 that outlasts the SDK's retries fails as `rate_limited`, with `retryAfterMs` when the service says; a vector whose length is not the declared dimension fails as `embedder_changed`. `pending()` reports the units a sync would send and their `price` in US dollars: texts, and their tokens when the embedder was given the model's tokenizer as `countTokens`; images, and their pixels read from the image headers; audio and video clips, and their seconds, from each view's time anchor, else from the WAV or MP4, MOV or M4A headers. The price is `"unknown"` where the vendor publishes none or a unit it is priced by was not counted; it is never an estimate. The prices are in `src/hosted/prices.json`, each row with its source URL; `node scripts/check-prices.ts` checks them by hand against the live pages.

## TwelveLabs

The `twelvelabs` route needs the optional peer `twelvelabs-js`. Install `twelvelabs-js@1.3.8` beside GroveIndex. Without it a sync fails as `dependency_missing` with the install command. Its model is `marengo3.5`: images, audio and video as jobs, and text through multi-input. Indexing sends each job input as an embedding task and records the task id in the index before it waits. It polls every `jobs.pollIntervalMs` (default 5000) for up to `jobs.timeoutMs` (default one hour) per sync. Each segment a task returns becomes its own row of the view's kind, named `<view>#s<n>.<i>` and anchored `startS` and `endS`, offset by the view's own start; the view's own row stays. A sync that stops, or that outlasts the wait and fails as `remote_failed`, leaves the id recorded, and the next sync polls it instead of sending the media again. A task that failed fails the sync as `remote_failed` with the vendor's reason, and the next sync submits it again. Finished results are kept with the vector cache, so the same content is not sent twice.

## What a search sends

A find embeds its words in every space, a hosted one included, so a hosted space is sent the words of every search. To stop that, say `embedQuery: false` on the request (`gidx find --no-embed-query`, the MCP `find` flag, the HTTP `find` body), or turn it off for the index or server: `embedWords: false` on `openIndex`, `--no-embed-words`, or `GROVEINDEX_EMBED_WORDS=false` for `gidx serve`. `embedQuery: true` still embeds the words under that setting. `mode: "keyword"` embeds nothing.

An example picture or recording (`like`, `--like <file>`) is sent to a hosted space only with `embedQuery: true` (`--embed-query`); otherwise it is found by its content hash among stored vectors.

The answer's `spacesLeftOut` names each space left out, as `{ space, input: "words" | "example", reason }`, and `gidx find` prints a `note:` line for each. The reason is `query` (the request said `embedQuery: false`), `setting` (the index or server turned it off), `not_asked` (an example a hosted space would have to embed, and the space holds none) or `read_only` (the space sends under `provider-terms` and a read-only index cannot record it).

## What each route receives

A hosted embedder sends its route the key from the variable named and the inputs it embeds. Indexing sends each changed view of a kind the space takes (a document's views are of five kinds: `image`, `audio`, `video`, `transcript` and `text`). A find sends its words to a hosted space unless turned off (see [What a search sends](#what-a-search-sends)). Public search (`gidx public`, `find_public`, `searchPublic`) refuses a hosted embedder unless `embedQuery` is set, since it would send the words, every thumbnail and the example image. `pending()` sends nothing. Per route:

- `cloudflare`: text, and for EmbeddingGemma 2 also image, audio and video bytes, to Workers AI through the named Cloudflare AI Gateway. [OpenAI's and Google's models](#openai-and-google-models-through-the-gateway) go through `gateway.ai.cloudflare.com` to the vendor: texts, and for Gemini also image, audio and video bytes. The default `"zero"` asks the gateway to skip content logging and bypass caching. With `"provider-terms"`, the gateway’s settings apply. See [Cloudflare retention and exceptions](privacy.md#cloudflare-workers-ai).
- `gateway`: texts only, to the Vercel AI Gateway (`ai-gateway.vercel.sh`). Under `retention: "zero"` (the default), every request sets the Gateway's `zeroDataRetention` and `disallowPromptTraining` options and pins no host, so the Gateway sends it to a host that serves the model with zero data retention, which may be another than the model's maker (such as Azure for OpenAI's models and Vertex for Google's). A model that no Gateway host serves with zero data retention fails as it does without the option. Under `retention: "provider-terms"`, `zeroDataRetention` is omitted and `disallowPromptTraining` is still sent.
- `openrouter`: texts, and image, audio and video bytes for the kinds the model takes, to `openrouter.ai`, with `dimensions` unless the catalog lists one fixed size. The one provider [OpenRouter embedding models](openrouter.md) lists as pinned is sent with fallbacks off and, under `retention: "zero"`, `zdr: true`; for open-weight models it is a host other than the model's maker.
- `openai`: texts to `api.openai.com`; `google`: texts, image bytes, and audio and video clips as inline bytes, to `generativelanguage.googleapis.com`; `mistral`: texts, and image bytes (data URIs) for `mistral-multimodal-embed`, to `api.mistral.ai`.
- `bedrock`: texts, image bytes, and for Nova document page images, audio and video bytes to `bedrock-runtime.<region>.amazonaws.com` (or the caller's `baseUrl`), with the key from the variable named or the named profile's signature. It runs on `@aws-sdk/client-bedrock-runtime`, an optional peer. Install `@aws-sdk/client-bedrock-runtime@3.1194.0` to use the route (a named profile also needs `@aws-sdk/credential-provider-ini@3.974.2`). It calls `InvokeModel` once per input, at most 4 calls at once per embedder, and the SDK's retries apply.
- `cohere`: texts and image bytes (data URIs) to `api.cohere.com`; `voyage`: texts, and image bytes (data URIs) for `voyage-multimodal-3.5`, to `api.voyageai.com`; `jina`: texts and image bytes to `api.jina.ai`.
- `twelvelabs`: texts, image bytes, audio and video to `api.twelvelabs.io`, media as embedding tasks.

OpenAI, Google, Cohere, Voyage, Jina, Mistral, Twelve Labs and Bedrock document no per-request retention or training option for embeddings, so none is sent; their account or organisation settings govern it. The caller's own vendor account governs retention, so each requires `retention: "provider-terms"` and fails as `invalid_input` naming the option without it. So do OpenAI's and Google's models on the `cloudflare` route.

`hostedEmbedder({ ..., retention })` takes `"zero"` (the default) or `"provider-terms"`; `embedder.hosted.retention` reports it. `"zero"` asks the route for zero data retention, and a model with no zero-data-retention host fails. `"provider-terms"` sends no such request, so the host's own terms apply. The index records the terms that applied to each hosted embedder, and once any run sent data under `"provider-terms"`, the record stays `"provider-terms"` while the index holds that embedder's vectors, a rebuild included. A query embedded under `"provider-terms"` (the words of a default search, or an example image or sound sent with `embedQuery: true`) widens the record before it is sent; a read-only index cannot write the record, so a search that did not say `embedQuery: true` leaves that space out (`read_only`) and one that did is refused as `invalid_input`; `gidx status` and the `status` tool report it (see [gidx status](cli.md#gidx-status)). On the CLI, `--allow-retention` sets `"provider-terms"`.

## Hosted converters

Conversions (`indexFolder`, `pendingFolder` and `folderStatus` options, and `folderSource` options) take `retention: "zero" | "provider-terms"`, default `"zero"`, the name and values a hosted embedder takes. GroveConvert's `vision` converter asks for zero data retention by default (terms `"zero"`). `mistral-ocr` sends to Mistral under the caller's account (terms `"provider-terms"`), so it runs only with `retention: "provider-terms"`; without it, indexing fails as `invalid_input` naming `retention` before any document is sent. GroveConvert 1.x declares these terms on `converter.retention`. A hosted converter that omits it runs under provider terms. The index records the terms for each hosted converter it used, as for embedders.

## Packages and models

The `gateway`, `google`, `cohere`, `voyage` and `openai` routes go through the AI SDK (`bedrock` runs on the AWS SDK, above, and `openrouter` on OpenRouter's SDK, below). Its packages are optional peer dependencies: `ai` 7.1.1, `@ai-sdk/gateway` 4.0.163, `@ai-sdk/google` 4.0.146, `@ai-sdk/cohere` 4.0.101, `@ai-sdk/openai` 4.0.141 and `voyage-ai-provider` 5.0.0. Install `ai` and the one your route needs, for example `npm install ai@7.1.1 @ai-sdk/google@4.0.146`. A route whose package is missing fails as `dependency_missing`, and its details name the package, the version and the install command. The `mistral` route goes through Mistral's official SDK, `@mistralai/mistralai` 4.2.0, also an optional peer dependency, and `jina` goes over plain fetch to Jina's REST API. Models:

- `google`: `gemini-embedding-2` (text, image, audio, video; 3072, or 768 or 1536).
- `cohere`: `embed-v5.0-pro` and `embed-v5.0-fast` (text, image; 2048, or 256, 512, 768, 1024 or 1536).
- `voyage`: `voyage-multimodal-3.5` (text, image; 1024 only) and `voyage-4` (text; 1024, or 256, 512 or 2048).
- `openai`: `text-embedding-3-large` (text; 3072, or 256 or 1024).
- `mistral`: `mistral-multimodal-embed` (text, image; 1024). Mistral's reference documents no video input for embeddings.
- `jina`: `jina-embeddings-v4` (text, image; 2048, or 128, 256, 512 or 1024).
- `gateway`, text only: OpenAI `text-embedding-3-large` and Google `gemini-embedding-2`. No Gateway host serves Voyage's models with zero data retention, so they are reached through the `voyage` route. The gateway route sends text only; whether the Gateway accepts image input for `gemini-embedding-2` is not verified.

Each SDK retries a 429 twice, honouring `retry-after`. So does the `cloudflare` route, which also retries when the service fails (HTTP 5xx). It does not wait past the search's own `deadlineMs`: it then fails at once. `embedder.spent()` returns what the requests cost; see [the library reference](library.md).

## OpenRouter

The `openrouter` route runs on OpenRouter's SDK, an optional peer dependency. Install `@openrouter/sdk@1.5.261`, or the route fails as `dependency_missing` with the install command. Under `retention: "zero"` (the default) every request sets `zdr: true`, so OpenRouter routes it only to zero-data-retention endpoints; under `"provider-terms"` it does not, and a model whose pinned provider was chosen for zero retention is pinned to a retaining one (see [OpenRouter embedding models](openrouter.md)). `dataCollection: "deny"` routes only to providers that do not collect data; on any other route it, and `provider`, is `invalid_input`. Its models, providers and prices are listed in [OpenRouter embedding models](openrouter.md). `provider: "<slug>"` pins another OpenRouter provider than the one listed, and is required for a model the list does not have. `embedder.usage` holds the last 1000 successful requests, oldest first, each `{ route, vendor, model, input, count, promptTokens?, cost?, isByok? }`; `onUsage(usage)` is called with each; an error it throws reaches the caller as thrown and stops the call, with that request already in `embedder.usage`. `cost` (credits, in US dollars) and `isByok` are what OpenRouter reports, never estimated, and `spent().usd` sums `cost`; other routes record `route`, `vendor`, `model`, `input` and `count`.
