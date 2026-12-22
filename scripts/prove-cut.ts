/**
 * Proves a server cuts pushed documents into passages inside its parser sandbox: a document
 * whose cutting never ends is refused within the time limit while other requests are answered,
 * and the sandbox cuts the passages the server's own process cuts.
 *
 * Run by hand with `node --test scripts/prove-cut.ts` on a non-root Linux host that has the
 * sandbox prerequisites (docs/server.md#ffmpeg-sandbox). Neither this machine's CI nor a
 * container that refuses `unshare` can start the sandbox, so `pnpm test` does not run it.
 */
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { AutoTokenizer } from "@huggingface/transformers";
import { GroveIndexClient } from "../src/client.ts";
import { createKey } from "../src/keys.ts";
import { FOLDER_FIELDS } from "../src/folder.ts";
import { LocalIndex } from "../src/local.ts";
import { convertFile, detectFile } from "../src/parser.ts";
import type { PassageModel } from "../src/passages.ts";
import { canonicalizePut } from "../src/push.ts";
import { serverScope } from "../src/sandbox.ts";
import { ScriptedEmbedder } from "../src/scripted.ts";
import { startServer } from "../src/server.ts";

// Where the sandbox cannot start, a server cuts Markdown in its own process, and the endless
// document below would hang this run: stop at once instead.
await serverScope(() => detectFile(new Uint8Array(Buffer.from("probe")), "probe.txt"));

const NEVER_ENDING = {
  version: "1.0",
  truncation: null,
  padding: null,
  added_tokens: [
    {
      id: 0,
      content: "[UNK]",
      single_word: false,
      lstrip: false,
      rstrip: false,
      normalized: false,
      special: true,
    },
  ],
  normalizer: null,
  pre_tokenizer: {
    type: "Split",
    pattern: { Regex: "(a+)+b" },
    behavior: "Isolated",
    invert: false,
  },
  post_processor: null,
  decoder: null,
  model: { type: "WordLevel", vocab: { "[UNK]": 0 }, unk_token: "[UNK]" },
};

async function tokenizerFolder(tokenizerJson: string | Buffer) {
  const dir = await mkdtemp(join(tmpdir(), "prove-cut-"));
  await writeFile(join(dir, "tokenizer.json"), tokenizerJson);
  await writeFile(join(dir, "tokenizer_config.json"), "{}");
  return dir;
}

async function countWith(dir: string) {
  const tokenizer = await AutoTokenizer.from_pretrained(dir, { local_files_only: true });
  return (text: string) => tokenizer.encode(text).length;
}

test("a pushed document whose cutting never ends is refused within the limit while other requests are answered", async () => {
  const limitMs = 5000;
  const dir = await tokenizerFolder(JSON.stringify(NEVER_ENDING));
  const store = await mkdtemp(join(tmpdir(), "prove-cut-index-"));
  const passageModel: PassageModel = {
    window: 256,
    count: await countWith(dir),
    measure: { tokenizer: dir },
  };
  const embedder = Object.assign(new ScriptedEmbedder(64), { passageModel });
  const index = await LocalIndex.open({ dir: store, embedder, fields: FOLDER_FIELDS });
  const { secret, entry } = createKey({ scope: "write", label: "prove-cut" });
  const server = await startServer({
    indexes: [index],
    keys: [entry],
    host: "127.0.0.1",
    port: 0,
    documentTimeoutMs: limitMs,
  });
  try {
    const client = new GroveIndexClient({ url: server.url, key: secret });
    await client.put({ id: "ordinary", markdown: "# Harbour\n\nHigh water at noon." });
    const started = performance.now();
    const endless = client.put({ id: "endless", markdown: `# Run\n\n${"a".repeat(80)}!` }).then(
      () => ({ error: undefined as unknown, at: performance.now() - started }),
      (error: unknown) => ({ error, at: performance.now() - started }),
    );
    const timed = async <T>(run: () => Promise<T>) => {
      const value = await run();
      return { value, at: performance.now() - started };
    };
    // Writes to one collection wait their turn; reads and health checks do not wait for the cut.
    const ready = await timed(async () => (await fetch(`${server.url}/readyz`)).status);
    const found = await timed(() => client.find({ words: "high water at noon", mode: "keyword" }));
    const refused = await endless;

    assert.equal((refused.error as { code?: string }).code, "decode_failed");
    assert.match((refused.error as Error).message, /timed out/);
    assert.ok(refused.at >= limitMs, `settled after ${refused.at} ms`);
    assert.ok(refused.at <= limitMs + 30_000, `settled after ${refused.at} ms`);
    for (const answered of [ready, found])
      assert.ok(answered.at < refused.at, `answered at ${answered.at} ms, after the refusal`);
    assert.equal(ready.value, 200);
    assert.equal(found.value.hits[0]?.id, "ordinary");
    await client.put({ id: "after", markdown: "# Ferry\n\nThe ferry leaves at dusk." });
    assert.equal(
      (await client.find({ words: "ferry dusk", mode: "keyword" })).hits[0]?.id,
      "after",
    );
  } finally {
    await server.close();
    await index.close();
    await rm(dir, { recursive: true, force: true });
    await rm(store, { recursive: true, force: true });
  }
});

test("the sandbox cuts the passages the server's process cuts", async () => {
  const dir = await tokenizerFolder(
    gunzipSync(readFileSync(new URL("../src/tokenizers/bge.json.gz", import.meta.url))),
  );
  try {
    const model: PassageModel = {
      window: 64,
      prefix: "passage: ",
      count: await countWith(dir),
      measure: { tokenizer: dir },
    };
    const sections = Array.from(
      { length: 12 },
      (_, i) =>
        `## Section ${i}\n\n${`Lighthouse keepers logged the tide and the weather on day ${i}. `.repeat(6)}`,
    );
    const markdown = `# Logbook\n\n${sections.join("\n\n")}`;
    const canonical = (
      await convertFile(Buffer.from(markdown), { hints: { mediaType: "text/markdown" } })
    ).document;
    const html = Buffer.from(
      `<h1>Tide</h1>${sections.map((s, i) => `<h2>Part ${i}</h2><p>${s.slice(s.indexOf("\n\n") + 2)}</p>`).join("")}`,
    ).toString("base64");
    const puts = [
      { id: "note", markdown },
      { id: "canonical", document: canonical },
      { id: "page", bytes: html, mediaType: "text/html" },
    ];
    for (const put of puts) {
      const read = () =>
        canonicalizePut(put as never, FOLDER_FIELDS, {}, undefined, undefined, model);
      const here = await read();
      const sandboxed = await serverScope(read);
      assert.equal(sandboxed.source.text, here.source.text, put.id);
      assert.deepEqual(
        JSON.parse(JSON.stringify(sandboxed.loaded.views)),
        JSON.parse(JSON.stringify(here.loaded.views)),
        put.id,
      );
      assert.ok(here.loaded.views.length > 1, `${put.id} was cut into several passages`);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
