# Workers AI text tokenizers

These files let the hosted embedder check text length locally without downloading model weights or sending a sample to a provider. Each gzip file contains a Hugging Face tokenizer definition with padding and truncation disabled.

The following files are unmodified upstream `tokenizer.json` files compressed with `gzip -n`.

- `bge.json.gz` uses [BAAI/bge-base-en-v1.5](https://huggingface.co/BAAI/bge-base-en-v1.5/blob/a5beb1e3e68b9ab74eb54cfd186867f64f240e1a/tokenizer.json), the English BGE v1.5 WordPiece vocabulary shared by small, base and large (MIT).
- `bge-m3.json.gz` uses [BAAI/bge-m3](https://huggingface.co/BAAI/bge-m3/blob/5617a9f61b028005a4858fdac845db406aefb181/tokenizer.json) (MIT).
- `qwen.json.gz` uses [Qwen/Qwen3-Embedding-0.6B](https://huggingface.co/Qwen/Qwen3-Embedding-0.6B/blob/97b0c614be4d77ee51c0cef4e5f07c00f9eb65b3/tokenizer.json) (Apache 2.0).
- `gemma.json.gz` uses [google/embeddinggemma-2](https://huggingface.co/google/embeddinggemma-2/blob/f9972ac22e696a105c482202646979e33e4b5a1e/tokenizer.json) (Apache 2.0).

`plamo.json.gz` is an encoding-only conversion of [pfnet/plamo-embedding-1b](https://huggingface.co/pfnet/plamo-embedding-1b/blob/51507f82e5884f7a9f2306038cfd4104b56748de/tokenizer.model) (Apache 2.0). The source SentencePiece model has SHA-256 `9603895be773fe5807f5183bf9279da4df3a81ce5941a1a9521e8b496201c69a`. The conversion reads the pieces with protobufjs, preserves vocabulary order and lists every two-piece split of each user-defined or normal piece in vocabulary order, sorting ties by left then right piece ID. It prepends the SentencePiece space marker, replaces spaces with that marker and keeps byte fallback. The single-input template adds the beginning-of-text token as specified in the model's tokenizer configuration.

See [LICENSE](LICENSE) for the Apache 2.0 terms.

## MIT license for BGE tokenizer data

Copyright (c) Beijing Academy of Artificial Intelligence

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
