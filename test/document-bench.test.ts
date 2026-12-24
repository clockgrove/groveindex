import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import { json } from "node:stream/consumers";
import { promisify } from "node:util";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { corpus } from "../bench/documents/run.ts";
import { rerank } from "../src/rerank.ts";

test("offline document CLI converts Markdown, indexes and finds answering sections", () => {
  const script = fileURLToPath(new URL("../bench/documents/run.ts", import.meta.url));
  const result = JSON.parse(
    execFileSync(process.execPath, [script, "--fixture"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }),
  );
  const perfect = { count: 2, recallAt10: 1, mrr: 1, anchorAccuracy: 1 };
  assert.deepEqual(result.quality, {
    overall: perfect,
    byKind: { literal: perfect },
    byFormat: { md: perfect },
  });
  assert.deepEqual(result.byMode, {
    hybrid: { quality: result.quality, signals: ["words-fulltext", "words-text"] },
    keyword: { quality: result.quality, signals: ["words-fulltext"] },
    vector: { quality: result.quality, signals: ["words-text"] },
  });
  for (const measurement of [result.indexMsPerMB, result.peakRssMB])
    assert.ok(Number.isFinite(measurement) && measurement > 0);
});

test("document fixture sends both passages and queries to the selected text endpoint", async (t) => {
  const inputs: string[] = [];
  const server = createServer(async (request, response) => {
    const { input, model } = (await json(request)) as { input: string[]; model: string };
    assert.equal(request.url, "/v1/embeddings");
    assert.equal(model, "fixture-model");
    inputs.push(...input);
    const data = input.map((text, index) => ({
      index,
      // Reverse both rankings so scripted keyword matches cannot stand in for this model.
      embedding:
        text.includes("Allow the dough") ||
        text.startsWith("baking.md") ||
        text.includes("When do I irrigate")
          ? [1, 0]
          : [0, 1],
    }));
    response.setHeader("Content-Type", "application/json");
    response.end(JSON.stringify({ data }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server[Symbol.asyncDispose]());
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const host = `127.0.0.1:${address.port}`;
  const script = fileURLToPath(new URL("../bench/documents/run.ts", import.meta.url));
  const { stdout } = await promisify(execFile)(process.execPath, [
    script,
    "--fixture",
    "--text-url",
    `http://${host}/v1`,
    "--text-model",
    "fixture-model",
  ]);
  const result = JSON.parse(stdout);
  assert.deepEqual(result.localEndpoint, {
    host,
    model: "fixture-model",
    dimension: 2,
    local: true,
  });
  assert.ok(inputs.some((input) => input.includes("Allow the dough to rise overnight.")));
  assert.ok(inputs.some((input) => input.includes("Irrigate tomatoes at dawn.")));
  assert.ok(inputs.includes("How long should the dough rise?"));
  assert.ok(inputs.includes("When do I irrigate tomatoes?"));
  assert.deepEqual(result.byMode.vector.quality.overall, {
    count: 2,
    recallAt10: 1,
    mrr: 0.5,
    anchorAccuracy: 0,
  });
});

test("credited corpus covers seven formats with distinct questions and typed answer locations", async () => {
  const { documents, queries } = await corpus();
  const formats = new Map(documents.map((d) => [d.id, d.format]));
  assert.equal(formats.size, documents.length);
  assert.ok(formats.size > 10);
  assert.deepEqual(
    new Set(formats.values()),
    new Set(["pdf", "scan", "docx", "pptx", "xlsx", "html", "md"]),
  );
  for (const doc of documents) {
    assert.ok(doc.title && doc.author && doc.license && doc.licenseUrl);
    assert.match(doc.url, /^https:\/\/raw\.githubusercontent\.com\//);
    assert.match(doc.sha256, /^[a-f0-9]{64}$/);
    assert.ok(doc.id.endsWith(`.${doc.format === "scan" ? "pdf" : doc.format}`));
  }
  assert.ok(queries.length >= 200);
  assert.equal(new Set(queries.map((q) => q.query.trim().toLowerCase())).size, queries.length);
  assert.deepEqual(new Set(queries.map((q) => q.kind)), new Set(["literal", "paraphrase"]));
  const labelled = new Set<string>();
  for (const { query, answers } of queries) {
    assert.ok(query.trim() && answers.length);
    for (const { id, anchor } of answers) {
      labelled.add(id);
      switch (formats.get(id)) {
        case "pdf":
        case "scan":
          assert.ok("page" in anchor && Number.isInteger(anchor.page) && anchor.page > 0);
          break;
        case "pptx":
          assert.ok("slide" in anchor && Number.isInteger(anchor.slide) && anchor.slide > 0);
          break;
        case "xlsx":
          assert.ok("sheet" in anchor && anchor.sheet);
          assert.match(anchor.range, /^[A-Z]+[1-9]\d*(?::[A-Z]+[1-9]\d*)?$/);
          break;
        default:
          assert.ok(
            "section" in anchor && anchor.section.length && anchor.section.every((s) => s.trim()),
          );
      }
    }
  }
  assert.deepEqual(labelled, new Set(formats.keys()));
});

test("reranking keeps ties in order and each document's best passage", async () => {
  const hits = Array.from({ length: 12 }, (_, i) => ({
    id: String(i),
    text: "answer " + i,
    anchor: { page: i + 1 },
  }));
  const groups = [hits.slice(0, 2), ...hits.slice(2).map((h) => [h])];
  const result = await rerank("question", groups, async (query, texts) => {
    assert.equal(query, "question");
    assert.deepEqual(
      texts,
      hits.map((h) => h.text),
    );
    return [0, 1, 1, 1, 1, 1, 1, 1, 1, 2, 0, 0];
  });
  assert.deepEqual(result, [hits[9], ...hits.slice(1, 9), ...hits.slice(10)]);
});

test("a document in a language the reranker does not read keeps its place", async () => {
  const first = { text: "The films are at the desk of the library." };
  const german = { text: "Die Filme sind in der Bibliothek und nicht bei dem Verleih." };
  const last = { text: "The members of the library like the films." };
  const later = Object.assign(async (_: string, texts: string[]) => texts.map((_, i) => i), {
    language: "en",
  } as const);
  assert.deepEqual(await rerank("films", [[first], [german], [last]], later), [
    last,
    german,
    first,
  ]);
  assert.equal(await rerank("films", [[german]], later), undefined);
  // A table has no language of its own, and goes with what is beside it.
  const table = { text: "| Q1 | 1200 |\n| Q2 | 1350 |" };
  assert.deepEqual(await rerank("films", [[table], [last]], later), [last, table]);
  assert.deepEqual(await rerank("what was the total of Q2", [[table]], later), [table]);
  assert.equal(await rerank("Q2", [[german], [table]], later), undefined);
});
