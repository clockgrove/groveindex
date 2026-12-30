import assert from "node:assert/strict";
import { mkdir, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import type { PutDocument } from "../../src/contract/documents.ts";
import { syncSource } from "../../src/sync-source.ts";
import { sha256Hex } from "../../src/source.ts";
import { GroveIndexError } from "../../src/errors.ts";
import { FOLDER_FIELDS, folderSource } from "../../src/folder.ts";
import { canonicalizePut } from "../../src/push.ts";
import { LanceStore } from "../../src/lance-store.ts";
import { LocalIndex, type LocalIndexOptions } from "../../src/local.ts";
import { MemoryStore } from "../../src/memory-store.ts";
import { ScriptedAudioEmbedder, ScriptedEmbedder } from "../../src/scripted.ts";
import type { LoadedView } from "../../src/source.ts";
import type { Row, Store } from "../../src/store.ts";
import { cleanup, tempDir } from "../helpers/fixture.ts";
import { until } from "../helpers/until.ts";

const dirs: string[] = [];
const locals: LocalIndex[] = [];
after(async () => {
  for (const l of locals) await l.close();
  await cleanup(...dirs);
});

async function open(extra: Partial<LocalIndexOptions> = {}) {
  const dir = await tempDir("push");
  dirs.push(dir);
  const memory = new MemoryStore();
  const counts = { upsert: 0, putSources: 0 };
  const store = new Proxy(memory, {
    get(target, prop) {
      const value = Reflect.get(target, prop, target);
      if (prop !== "upsert" && prop !== "putSources") return value;
      return (...args: unknown[]) => {
        counts[prop]++;
        return (value as (...a: unknown[]) => unknown).apply(target, args);
      };
    },
  }) as Store;
  const index = await LocalIndex.open({
    dir,
    embedder: new ScriptedEmbedder(),
    fields: FOLDER_FIELDS,
    store,
    ...extra,
  });
  locals.push(index);
  return { index, dir, counts };
}

const code = (c: string, text?: string) => (e: unknown) => {
  assert.ok(e instanceof GroveIndexError, String(e));
  assert.equal(e.code, c);
  if (text !== undefined) assert.ok(e.message.includes(text), e.message);
  return true;
};

const client = { name: "agent", version: "1.2" };

describe("put and remove", () => {
  it("indexes markdown, bytes and files, found by words, with provenance and metadata", async () => {
    const { index, dir } = await open();
    const files = await tempDir("push-files");
    dirs.push(files);
    await writeFile(join(files, "note.md"), "# Harbour\nfishing boats at the harbour");
    await writeFile(join(files, "plain.txt"), "granite quarry above the valley");
    const one = await index.put(
      {
        id: "a",
        markdown: "lantern glowing on a wooden porch",
        via: "fetch",
        sourceUri: "https://example.test/a",
        retrievedAt: "2026-01-01T00:00:00Z",
        metadata: { rank: 3, nested: { ok: true } },
      },
      { client },
    );
    assert.deepEqual(one.writtenIds, ["a"]);
    const hit = (await index.find({ words: "lantern porch" })).hits[0];
    assert.equal(hit?.id, "a");
    assert.equal(hit.provenance.origin, "push");
    assert.equal(hit.provenance.via, "fetch");
    assert.equal(hit.provenance.sourceUri, "https://example.test/a");
    assert.equal(hit.provenance.retrievedAt, "2026-01-01T00:00:00Z");
    assert.ok(hit.provenance.pushedAt);
    assert.deepEqual(hit.provenance.client, client);
    assert.deepEqual(hit.metadata, { rank: 3, nested: { ok: true } });

    const batch: PutDocument[] = [
      { id: "img", bytes: Buffer.from("crystal cave").toString("base64"), mediaType: "image/png" },
      {
        id: "txt",
        bytes: Buffer.from("river delta wetlands").toString("base64"),
        mediaType: "text/plain; charset=utf-8",
      },
      { id: "md", file: join(files, "note.md") },
      { id: "plain", file: join(files, "plain.txt") },
    ];
    const result = await index.put(batch);
    assert.deepEqual(result.writtenIds, ["img", "txt", "md", "plain"]);
    for (const [words, id] of [
      ["crystal cave", "img"],
      ["river delta", "txt"],
      ["harbour boats", "md"],
      ["granite quarry", "plain"],
    ] as const) {
      assert.equal((await index.find({ words })).hits[0]?.id, id);
    }
    assert.equal((await index.status()).documents, 5);
    await assert.rejects(
      index.put({ id: "gone", file: join(dir, "missing.md") }),
      code("invalid_input", "missing.md"),
    );
  });

  it("writes nothing for unchanged content, even with another retrievedAt", async () => {
    const { index, counts } = await open();
    const doc = { id: "a", markdown: "lantern porch", retrievedAt: "2026-01-01T00:00:00Z" };
    await index.put(doc, { client });
    const pushedAt = (await index.find({ words: "lantern" })).hits[0]?.provenance.pushedAt;
    const before = { ...counts };
    const again = await index.put({ ...doc, retrievedAt: "2026-02-02T00:00:00Z" }, { client });
    assert.deepEqual(again, {
      writtenIds: [],
      unchangedIds: ["a"],
      embeddedImages: 0,
      embeddedTexts: 0,
      embeddedAudio: 0,
      transcribedS: 0,
    });
    assert.deepEqual(counts, before);
    assert.equal((await index.find({ words: "lantern" })).hits[0]?.provenance.pushedAt, pushedAt);
  });

  it("replaces a document whose markdown or metadata changed", async () => {
    const { index } = await open();
    await index.put({ id: "a", markdown: "lantern porch", metadata: { v: 1 } });
    assert.deepEqual(
      (await index.put({ id: "a", markdown: "lantern porch", metadata: { v: 2 } })).writtenIds,
      ["a"],
    );
    assert.deepEqual((await index.find({ words: "lantern" })).hits[0]?.metadata, { v: 2 });
    await index.put({ id: "a", markdown: "crystal cave" });
    assert.equal((await index.find({ words: "crystal" })).hits[0]?.id, "a");
    assert.equal(
      (await index.find({ words: "lantern" })).hits.filter((h) => h.id === "a").length,
      1,
    );
    assert.ok(
      !(await index.find({ words: "lantern" })).hits.some((h) => h.text?.includes("lantern")),
    );
    assert.equal((await index.status()).documents, 1);
  });

  it("patches declared fields by id and filter without the original media or embedding", async (t) => {
    const embedder = new ScriptedEmbedder();
    const { index, dir } = await open({
      store: undefined,
      embedder,
      fields: { access: "string", rating: "number" },
    });
    const file = join(dir, "original.md");
    await writeFile(file, "a lighthouse at dawn");
    const fields = { access: "public", rating: 2 };
    const original = { id: "a", file, fields };
    await index.put([original, { id: "b", markdown: "a hillside at dusk", fields }]);
    await unlink(file);
    const text = t.mock.method(embedder, "embedTexts");
    const image = t.mock.method(embedder, "embedImages");
    assert.deepEqual(await index.patch(["a", "missing", "a"], { access: "private" }), {
      patched: 1,
      queued: 0,
    });
    const selector = { filter: [{ field: "access", op: "=" as const, value: "private" }] };
    assert.deepEqual(await index.patch(selector, { rating: 4 }), { patched: 1, queued: 0 });
    assert.equal(text.mock.callCount(), 0);
    assert.equal(image.mock.callCount(), 0);
    assert.deepEqual((await index.get({ id: "a" }))?.fields, { access: "private", rating: 4 });
    assert.deepEqual((await index.get({ id: "b" }))?.fields, fields);
    assert.equal((await index.find({ words: "lighthouse", ...selector })).hits[0]?.id, "a");
    await assert.rejects(index.patch("a", { rating: "four" }), code("invalid_input"));
    await assert.rejects(index.patch("a", { unknown: "x" }), code("invalid_input"));
    await assert.rejects(index.patch({ filter: [] }, { rating: 1 }), code("invalid_input"));
    await writeFile(file, "a lighthouse at dawn");
    assert.deepEqual((await index.put(original)).writtenIds, ["a"]);
    assert.deepEqual((await index.get({ id: "a" }))?.fields, fields);
  });

  it("patches synced documents by id and filter while remove respects ownership", async () => {
    const { index } = await open({ store: undefined, fields: { access: "string" } });
    await index.sync({
      origin: "archive",
      documents: [
        {
          id: "a",
          uri: "doc:a",
          version: "1",
          content: {
            sha256: "a",
            views: [{ kind: "text", view: "main", sha256: sha256Hex("lantern"), text: "lantern" }],
          },
        },
      ],
    });
    const selector = { filter: [{ field: "access", op: "=" as const, value: "private" }] };
    assert.deepEqual(await index.patch("a", { access: "private" }), { patched: 1, queued: 0 });
    assert.equal((await index.remove(selector)).removed, 0);
    await assert.rejects(index.remove("a"), code("conflict", "archive"));
    assert.deepEqual(await index.patch(selector, { access: "public" }), { patched: 1, queued: 0 });
    assert.deepEqual((await index.get({ id: "a" }))?.fields, { access: "public" });
    assert.equal((await index.find({ words: "lantern" })).hits[0]?.provenance.origin, "archive");
  });

  async function mutationBatch() {
    const dir = await tempDir("mutation");
    dirs.push(dir);
    const embedder = new ScriptedEmbedder();
    const fields = { access: "string" } as const;
    const store = await LanceStore.open(dir, { embedders: [embedder], fields });
    const index = await LocalIndex.open({ store, embedder, fields, dir });
    locals.push(index);
    await index.put(["a", "b"].map((id) => ({ id, markdown: id, fields: { access: "public" } })));
    return { index, store, embedder, fields };
  }

  for (const operation of ["patch", "remove"] as const) {
    it(`${operation} chooses by what a waiting save will make of a document`, async (t) => {
      const { index, store, fields } = await mutationBatch();
      const selector = { filter: [{ field: "access", op: "=" as const, value: "public" }] };
      // Another program's save of a waits in the ledger while it is embedded.
      const embedder = new ScriptedEmbedder();
      const gate = Promise.withResolvers<void>();
      const embedTexts = embedder.embedTexts.bind(embedder);
      t.mock.method(embedder, "embedTexts", async (...asked: Parameters<typeof embedTexts>) => {
        await gate.promise;
        return embedTexts(...asked);
      });
      const other = await LocalIndex.open({
        store: await LanceStore.open(store.dir, { embedders: [embedder], fields }),
        embedder,
        fields,
        dir: store.dir,
      });
      locals.push(other);
      const ledger = await store.ledger(true);
      const earlier = other.put({ id: "a", markdown: "a again", fields: { access: "private" } });
      await until(async () => ledger.waiting().length === 1);
      // The change is for b, and for a as the index holds it: not for the save of a.
      const changed =
        operation === "patch"
          ? await index.patch(selector, { access: "hidden" })
          : await index.remove(selector);
      assert.equal(ledger.waiting().length, 1);
      const now = (await index.get({ id: "a" }))?.fields;
      assert.deepEqual(now, operation === "patch" ? { access: "hidden" } : undefined);
      gate.resolve();
      await earlier;
      assert.equal(changed.queued, 0);
      if (operation === "patch")
        assert.deepEqual((await index.get({ id: "b" }))?.fields, { access: "hidden" });
      else assert.equal(await index.get({ id: "b" }), null);
      assert.deepEqual((await index.get({ id: "a" }))?.fields, { access: "private" });
    });
  }

  it("removes exactly matching pushed documents and rejects undeclared filters", async () => {
    const { index } = await open({
      store: undefined,
      fields: { access: "string", rating: "number" },
    });
    await index.put([
      { id: "a", markdown: "one", fields: { access: "private", rating: 1 } },
      { id: "b", markdown: "two", fields: { access: "public", rating: 1 } },
      { id: "c", markdown: "three", fields: { access: "private", rating: 3 } },
      { id: "d", markdown: "four", fields: { rating: 1 } },
      { id: "e", markdown: "five", fields: { access: "private", rating: 1 } },
    ]);
    const unknown = { filter: [{ field: "missing", op: "=" as const, value: "x" }] };
    await assert.rejects(index.remove(unknown), code("invalid_input"));
    await assert.rejects(index.patch(unknown, { rating: 2 }), code("invalid_input"));
    await assert.rejects(index.remove({ filter: [] }), code("invalid_input"));
    const { removed } = await index.remove({
      filter: [
        { field: "access", op: "!=", value: "public" },
        { field: "rating", op: "<", value: 2 },
      ],
    });
    assert.equal(removed, 2);
    assert.deepEqual(
      (await index.list()).documents.map((d) => d.id),
      ["b", "c", "d"],
    );
  });

  it("removes a document and skips an unknown id", async () => {
    const { index } = await open();
    await index.put([
      { id: "a", markdown: "lantern porch" },
      { id: "b", markdown: "crystal cave" },
    ]);
    assert.equal((await index.remove("a")).removed, 1);
    assert.equal((await index.status()).documents, 1);
    assert.ok(!(await index.find({ words: "lantern" })).hits.some((h) => h.id === "a"));
    assert.equal((await index.remove(["nope", "zip"])).removed, 0);
  });

  it("refuses a media type it cannot read and accepts image and audio", async () => {
    const unreadable = {
      id: "z",
      bytes: Buffer.from([0, 1, 2]).toString("base64"),
      mediaType: "application/octet-stream",
    };
    const { index } = await open();
    await assert.rejects(
      index.put(unreadable),
      code("unsupported_media", "application/octet-stream"),
    );
    await index.put({
      id: "i",
      bytes: Buffer.from("x").toString("base64"),
      mediaType: "IMAGE/PNG",
    });
    const audio = await open({ spaces: [new ScriptedAudioEmbedder()] });
    const r = await audio.index.put({
      id: "w",
      bytes: Buffer.from("a tone").toString("base64"),
      mediaType: "audio/wav",
    });
    assert.deepEqual(r.writtenIds, ["w"]);
    assert.ok(r.embeddedAudio > 0);
    const files = await tempDir("push-files");
    dirs.push(files);
    await writeFile(join(files, "x.bin"), Buffer.from([0, 1, 2]));
    await assert.rejects(
      index.put({ id: "f", file: join(files, "x.bin") }),
      code("unsupported_media", "application/octet-stream"),
    );
  });

  it("refuses a body over the limit, in bytes or in a file", async () => {
    const { index } = await open({ bodyLimit: 16 });
    await assert.rejects(
      index.put({ id: "m", markdown: "x".repeat(17) }),
      code("payload_too_large", "16"),
    );
    await assert.rejects(
      index.put({
        id: "b",
        bytes: Buffer.from("x".repeat(17)).toString("base64"),
        mediaType: "text/plain",
      }),
      code("payload_too_large", "16"),
    );
    const files = await tempDir("push-files");
    dirs.push(files);
    await writeFile(join(files, "big.txt"), "x".repeat(17));
    await assert.rejects(
      index.put({ id: "f", file: join(files, "big.txt") }),
      code("payload_too_large", "16"),
    );
    await index.put({ id: "ok", markdown: "x".repeat(16) });
  });

  it("reads pushed Markdown as it reads the same file in a folder, HTML blocks included", async () => {
    const root = await tempDir("push-html");
    dirs.push(root);
    const files = {
      "centred.md": '# Lamp\n\n<div align="center">\n  <b>Copper</b> lantern\n</div>\n\nafter\n',
      "details.md": "<details>\n<summary>More</summary>\nhidden bridge\n\n</details>\n\nend\n",
      "table.md":
        "<table><tr><th>City</th><th>Rain</th></tr><tr><td>Bergen</td><td>heavy</td></tr></table>\n",
      "front.md": "---\ntitle: Kept\n---\n\nbody\n",
      "code.md": `# Log\n\n\`\`\`\nstart\n${"-".repeat(120)}\nend\n\`\`\`\n`,
    };
    for (const [name, text] of Object.entries(files)) await writeFile(join(root, name), text);
    const folder = folderSource(root);
    const seen: string[] = [];
    for (const item of await folder.list()) {
      const name = item.path as keyof typeof files;
      const { loaded } = await canonicalizePut({ id: name, markdown: files[name] }, FOLDER_FIELDS);
      const passages = (views: LoadedView[]) =>
        views.map(({ kind, text, plain, anchor }) => ({ kind, text, plain, anchor }));
      assert.deepEqual(passages(loaded.views), passages((await folder.load(item)).views), name);
      seen.push(...loaded.views.map((v) => v.plain ?? v.text ?? ""));
    }
    for (const words of [
      "Copper lantern",
      "hidden bridge",
      "City: Bergen; Rain: heavy",
      "-".repeat(120),
    ])
      assert.ok(
        seen.some((plain) => plain.includes(words)),
        words,
      );
    assert.ok(!seen.some((plain) => plain.includes("title:")));
  });

  it("keeps origins apart", async () => {
    const { index } = await open();
    const root = await tempDir("push-folder");
    dirs.push(root);
    await mkdir(join(root, "sub"), { recursive: true });
    await writeFile(join(root, "kept.md"), "folder kept words");
    await writeFile(join(root, "sub", "other.md"), "folder other words");
    const folder = folderSource(root);
    await syncSource(index, folder);
    const folderIds = (await index.find({ words: "folder", limit: 10 })).hits.map((h) => h.id);
    assert.ok(folderIds.length >= 2);
    await index.put({ id: "pushed", markdown: "lantern porch" });

    await writeFile(join(root, "kept.md"), "folder changed words");
    await syncSource(index, folder);
    await syncSource(index, folder, { rebuild: true });
    const lantern = (await index.find({ words: "lantern", limit: 10 })).hits;
    assert.equal(lantern.find((h) => h.id === "pushed")?.provenance.origin, "push");
    const changed = (await index.find({ words: "changed", limit: 10 })).hits;
    assert.equal(changed.find((h) => h.id === folderIds[0])?.provenance.origin, "folder");

    const held = folderIds[0] as string;
    await assert.rejects(index.put({ id: held, markdown: "mine" }), code("conflict", "folder"));
    await assert.rejects(index.remove(held), code("conflict", "folder"));
    await assert.rejects(
      index.sync({ documents: [{ id: "pushed", uri: "u", version: "1" }] }),
      code("conflict", "push"),
    );
    await assert.rejects(index.sync({ origin: "push", documents: [] }), code("invalid_input"));
    assert.equal((await index.status()).documents, folderIds.length + 1);
  });

  it("refuses a wrong collection, a missing body, two bodies, and a repeated id", async () => {
    const { index } = await open({ collection: "mine" });
    await assert.rejects(
      index.put({ id: "a", markdown: "x", collection: "other" }),
      code("invalid_input", "other"),
    );
    await assert.rejects(index.put({ id: "a" }), code("invalid_input"));
    await assert.rejects(
      index.put({ id: "a", markdown: "x", file: "/x.md" }),
      code("invalid_input"),
    );
    await assert.rejects(index.put({ id: "", markdown: "x" }), code("invalid_input"));
    await assert.rejects(
      index.put({ id: "a", markdown: "x", title: "T" } as PutDocument),
      code("invalid_input", "title"),
    );
    await assert.rejects(
      index.put([
        { id: "a", markdown: "x" },
        { id: "a", markdown: "y" },
      ]),
      code("invalid_input"),
    );
    await index.put({ id: "a", markdown: "x", collection: "mine" });
  });

  it("keeps the data of a picture in Markdown out of the text, and indexes the picture", async () => {
    const data = Buffer.from("a red card").toString("base64");
    const { loaded } = await canonicalizePut(
      { id: "a", markdown: `The lantern.\n\n![A card](data:image/png;base64,${data})\n` },
      FOLDER_FIELDS,
    );
    const [text, image] = ["text", "image"].map((kind) =>
      loaded.views.filter((view) => view.kind === kind),
    );
    assert.deepEqual(
      text!.map((view) => view.text),
      ["The lantern.\n\n![A card](image1.png)"],
    );
    assert.deepEqual(
      image!.map((view) => Buffer.from(view.image!).toString()),
      ["a red card"],
    );
  });

  it("makes anchored hits of a canonical document", async () => {
    const { index } = await open();
    const markdown = "a long report about many things\n\nvolcano eruption ash cloud";
    const start = markdown.indexOf("volcano");
    await index.put({
      id: "doc",
      document: {
        markdown,
        metadata: { mediaType: "application/pdf" },
        anchors: [
          { id: "p1", page: 1 },
          { id: "p7", page: 7 },
        ],
        segments: [
          { start: 0, end: start - 2, anchors: ["p1"] },
          { start, end: markdown.length, anchors: ["p7"] },
        ],
        assets: [],
        warnings: [],
        producer: { name: "test", version: "1", converter: "fixture", leavesMachine: false },
      },
    });
    const hit = (await index.find({ words: "volcano eruption" })).hits[0];
    assert.equal(hit?.id, "doc");
    assert.deepEqual(hit.anchor, { page: 7 });
  });
});
