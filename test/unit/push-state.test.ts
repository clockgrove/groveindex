import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import groveConvert from "@clockgrove/groveconvert/package.json" with { type: "json" };
import { FOLDER_FIELDS } from "../../src/folder.ts";
import { LocalIndex } from "../../src/local.ts";
import { ScriptedEmbedder } from "../../src/scripted.ts";
import { cleanup, tempDir } from "../helpers/fixture.ts";

const dirs: string[] = [];
const locals: LocalIndex[] = [];
after(async () => {
  for (const l of locals) await l.close();
  await cleanup(...dirs);
});

async function filesUnder(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { recursive: true, withFileTypes: true });
  return entries.filter((e) => e.isFile()).map((e) => join(e.parentPath, e.name));
}

describe("what an index keeps of a pushed file", () => {
  it("keeps the canonical document and provenance, never the file", async () => {
    const state = await tempDir("state");
    const source = await tempDir("state-source");
    dirs.push(state, source);
    const index = await LocalIndex.open({
      dir: state,
      embedder: new ScriptedEmbedder(),
      fields: FOLDER_FIELDS,
    });
    locals.push(index);

    const csvPath = join(source, "stock.csv");
    const mdPath = join(source, "memo.md");
    const csv = Buffer.from("alpha,beta,gamma\nquince,pear,medlar\nrowan,sloe,haw\n");
    const memo = Buffer.from("# Memo\n\nUNIQUE-MARKER-LINE-7731 about cormorants nesting\n");
    await writeFile(csvPath, csv);
    await writeFile(mdPath, memo);
    await index.put([
      { id: "stock", file: csvPath },
      { id: "memo", file: mdPath },
    ]);

    const sha = createHash("sha256").update(csv).digest("hex");
    const files = await filesUnder(state);
    assert.ok(files.length > 0);
    for (const f of files) {
      const bytes = await readFile(f);
      assert.equal(bytes.indexOf(csv), -1, f);
      assert.equal(bytes.indexOf("alpha,beta,gamma"), -1, f);
      assert.notEqual(createHash("sha256").update(bytes).digest("hex"), sha, f);
    }

    const query = { words: "quince pear medlar" };
    const hit = (await index.find(query)).hits[0];
    assert.equal(hit?.id, "stock");
    assert.deepEqual(hit.anchor, { sheet: "Sheet1", range: "A1:C3" });
    assert.equal(hit.provenance.sourcePath, csvPath);
    assert.equal(hit.provenance.sha256, sha);
    assert.equal(hit.provenance.size, csv.length);
    assert.equal(hit.provenance.mediaType, "text/csv");
    assert.deepEqual(hit.provenance.converter, {
      id: "@clockgrove/groveconvert/csv@3",
      revision: groveConvert.version,
    });

    await rm(csvPath);
    assert.equal((await stat(mdPath)).isFile(), true);
    const after = (await index.find(query)).hits[0];
    assert.equal(after?.id, "stock");
    assert.deepEqual(after.anchor, { sheet: "Sheet1", range: "A1:C3" });

    const changed = Buffer.from("alpha,beta,gamma\nturnip,swede,parsnip\nsorrel,chard,kale\n");
    await writeFile(csvPath, changed);
    assert.equal(
      (await index.find({ words: "turnip swede parsnip" })).hits[0]?.id !== "stock",
      true,
    );
    await index.put({ id: "stock", file: csvPath });
    const fresh = (await index.find({ words: "turnip swede parsnip" })).hits[0];
    assert.equal(fresh?.id, "stock");
    assert.deepEqual(fresh.anchor, { sheet: "Sheet1", range: "A1:C3" });
    assert.equal(fresh.provenance.sha256, createHash("sha256").update(changed).digest("hex"));
  });
});
