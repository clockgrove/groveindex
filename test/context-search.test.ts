import assert from "node:assert/strict";
import { it } from "node:test";
import { pendingWork, refreshTree } from "../src/indexer.ts";
import { LanceStore } from "../src/lance-store.ts";
import { MemoryStore } from "../src/memory-store.ts";
import { ScriptedEmbedder } from "../src/scripted.ts";
import { cleanup, tempDir } from "./helpers/fixture.ts";

for (const backend of ["LanceDB", "memory"]) {
  it(`${backend} searches title and nested headings while preserving passage text and anchors`, async (t) => {
    const dir = await tempDir("context");
    const fields = { title: "string" } as const;
    const embedders = [new ScriptedEmbedder()];
    const store =
      backend === "memory"
        ? new MemoryStore(fields)
        : await LanceStore.open(dir, { fields, embedders });
    t.after(async () => {
      if (store instanceof LanceStore) store.close();
      await cleanup(dir);
    });
    const section = { section: ["Installation", "macOS"] };
    const page = { page: 7 };
    const cue = { startS: 5, endS: 12 };
    await refreshTree({
      store,
      fields,
      embedders,
      tree: "main",
      source: {
        list: async () => [
          {
            id: "manual",
            path: "manual.md",
            uri: "doc://manual",
            version: "1",
            fields: { title: "Compass" },
            text: "Summary",
          },
          {
            id: "brief",
            path: "brief.md",
            uri: "doc://brief",
            version: "1",
            fields: { title: "Compass" },
            text: "Abstract",
          },
        ],
        load: async (item) =>
          item.id === "brief"
            ? { bytes: Buffer.from("brief"), views: [] }
            : {
                bytes: Buffer.from("manual"),
                views: [
                  {
                    view: "",
                    kind: "text",
                    text: "Run setup.",
                    context: "Guide › Linux",
                    anchor: page,
                  },
                  { view: "bare", kind: "text", text: "Notes", context: "" },
                  { view: "chapter", kind: "text", text: "Open the package.", anchor: section },
                  { view: "cue", kind: "transcript", text: "Restart afterwards.", anchor: cue },
                ],
              },
      },
    });
    await store.optimize();
    const hits = async (text: string) =>
      (await store.query({ text, limit: 10 })).map(({ row }) => [row.text, row.anchor]).sort();
    const chapter = ["Open the package.", section];
    assert.deepEqual(await hits("Compass"), [chapter, ["Restart afterwards.", cue]]);
    for (const term of ["Installation", "macOS", "package"])
      assert.deepEqual(await hits(term), [chapter]);
    for (const term of ["Guide", "Linux", "setup"])
      assert.deepEqual(await hits(term), [["Run setup.", page]]);
    assert.deepEqual(await hits("Notes"), [["Notes", undefined]]);
    assert.deepEqual(await hits("Abstract"), [["Abstract", undefined]]);
    assert.deepEqual(await hits("Summary"), [["Summary", undefined]]);
  });

  it(`${backend} refreshes context alone with and without pending work`, async (t) => {
    const dir = await tempDir("context");
    const fields = {};
    const embedders = [new ScriptedEmbedder()];
    const store =
      backend === "memory"
        ? new MemoryStore(fields)
        : await LanceStore.open(dir, { fields, embedders });
    t.after(async () => {
      if (store instanceof LanceStore) store.close();
      await cleanup(dir);
    });
    let context = "Linux";
    const options = {
      tree: "main",
      store,
      fields,
      embedders,
      source: {
        list: async () => [
          { id: "manual", path: "manual.md", uri: "doc://manual", version: context },
        ],
        load: async () => ({
          bytes: Buffer.from("manual"),
          views: [{ view: "", kind: "text" as const, text: "Run setup.", context }],
        }),
      },
    };
    await refreshTree(options);
    for (const next of ["macOS", "Windows"]) {
      const old = context;
      context = next;
      if (next === "macOS") await pendingWork(options);
      const result = await refreshTree(options);
      assert.equal(result.written, 1);
      assert.equal(result.embeddedTexts, 0);
      await store.optimize();
      assert.deepEqual(await store.query({ text: old, limit: 10 }), []);
      assert.deepEqual(
        (await store.query({ text: next, limit: 10 })).map(({ row }) => row.text),
        ["Run setup."],
      );
    }
  });
}
