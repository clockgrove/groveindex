# OpenRouter embedding models

The `openrouter` route sends `<vendor>/<model>` as OpenRouter's model id. For example, `--embedder openrouter/cohere/embed-5-pro` or `hostedEmbedder({ route: "openrouter", vendor: "cohere", model: "embed-5-pro", key: { keyEnv: "OPENROUTER_API_KEY" } })`.

Every request sends `provider.zdr: true`, so OpenRouter serves it only from a zero-data-retention endpoint and refuses it when the pinned provider has none.

The list below is OpenRouter's API reference as read on 2026-12-20. Models come from [`GET https://openrouter.ai/api/v1/embeddings/models`](https://openrouter.ai/docs/api/api-reference/embeddings/list-all-embeddings-models). Providers come from `GET https://openrouter.ai/api/v1/models/{id}/endpoints`. OpenRouter adds and removes models, so check the live list.

- **Takes** is the input modalities OpenRouter lists, or for `google/gemini-embedding-2` the ones the route offers. OpenRouter lists `file`, but GroveIndex sends only text, image, audio and video.
- **Providers** is OpenRouter's provider slugs that serve the model.
- **Pinned** is the provider the route sends in `provider.only`, with `allowFallbacks: false`. It is the provider whose slug matches the model's namespace, else the first OpenRouter lists. For open-weight models it is a host other than the model's maker, such as `deepinfra`. `provider: "<slug>"` pins another; a model not listed here needs it.
- **Dimensions** is the catalog's default size first, then the other sizes the model accepts. A model with "—" is outside the catalog. The caller gives `dimension`, and `inputs` for images.
- **Prices** are OpenRouter's, in US dollars. Its `prompt` price per token is shown per 1M tokens. Its `image` price is per input image. Its `image_token` and `audio` prices are per token, shown per 1M tokens.

`pending()` prices text per 1M tokens and images per image, from `src/hosted/prices.json`. A price per image token or audio token, which GroveIndex does not count, is `"unknown"`. So is video, which has no published price. GroveIndex never estimates a price.

`google/gemini-embedding-2` is served only by `google-vertex` under `zdr: true`, which takes one input per request, so the route sends one request per input for it and the `google` route is faster for large libraries. OpenRouter lists its `image` price of $0.00000045 but bills it per image token (258 tokens for a small PNG), so its image price is `"unknown"`.

| Model                                   | Takes       | Providers                                              | Pinned          | Text, per 1M tokens | Other published prices                              | Dimensions                      |
| --------------------------------------- | ----------- | ------------------------------------------------------ | --------------- | ------------------- | --------------------------------------------------- | ------------------------------- |
| `cohere/embed-5-fast`                   | text, image | `cohere`                                               | `cohere`        | $0.08               | $0.4 per 1M image tokens                            | 2048, 256, 512, 768, 1024, 1536 |
| `cohere/embed-5-pro`                    | text, image | `cohere`                                               | `cohere`        | $0.12               | $0.4 per 1M image tokens                            | 2048, 256, 512, 768, 1024, 1536 |
| `google/gemini-embedding-2`             | text, image | `google-ai-studio`, `google-vertex`                    | `google-vertex` | $0.2                | $0.45 per 1M image tokens, $6.5 per 1M audio tokens | 3072, 768, 1536                 |
| `mistralai/codestral-embed-2505`        | text        | `mistral`                                              | `mistral`       | $0.15               | —                                                   | —                               |
| `mongodb/voyage-4`                      | text        | `voyageai`                                             | `voyageai`      | $0.06               | —                                                   | 1024, 256, 512, 2048            |
| `mongodb/voyage-4-large`                | text        | `voyageai`                                             | `voyageai`      | $0.12               | —                                                   | —                               |
| `mongodb/voyage-4-lite`                 | text        | `voyageai`                                             | `voyageai`      | $0.02               | —                                                   | —                               |
| `mongodb/voyage-code-4`                 | text        | `voyageai`                                             | `voyageai`      | $0.12               | —                                                   | —                               |
| `mongodb/voyage-multimodal-3.5`         | text, image | `voyageai`                                             | `voyageai`      | $0.12               | —                                                   | 1024                            |
| `nvidia/nemotron-3.5-embed-1b`          | text, image | `deepinfra`                                            | `deepinfra`     | $0.015              | $0.035 per 1M image tokens                          | —                               |
| `openai/text-embedding-3-large`         | text        | `azure`, `openai`                                      | `openai`        | $0.13               | —                                                   | 3072, 256, 1024                 |
| `perplexity/pplx-embed-v1-0.6b`         | text        | `perplexity`                                           | `perplexity`    | $0.004              | —                                                   | —                               |
| `perplexity/pplx-embed-v1-4b`           | text        | `perplexity`                                           | `perplexity`    | $0.03               | —                                                   | —                               |
| `perplexity/pplx-embed-v2-context-0.6b` | text, image | `perplexity`                                           | `perplexity`    | $0.02               | $0.4 per 1M image tokens                            | —                               |
| `perplexity/pplx-embed-v2-context-9b`   | text, image | `perplexity`                                           | `perplexity`    | $0.12               | $0.42 per 1M image tokens                           | —                               |
| `qwen/qwen3-embedding-4b`               | text        | `deepinfra`, `primeintellect`                          | `deepinfra`     | $0.02               | —                                                   | —                               |
| `qwen/qwen3-embedding-8b`               | text        | `deepinfra`, `nebius`, `primeintellect`, `siliconflow` | `deepinfra`     | $0.01               | —                                                   | —                               |
