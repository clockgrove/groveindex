/** Several values of one field filter in the store, and `<`/`>` order version values. */
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import type { SearchIndex } from "../../src/find.ts";
import { cleanup, openProject, projectRoot, tempDir } from "../helpers/fixture.ts";
import type { FixtureFile } from "../helpers/fixture.ts";

async function project(files: Record<string, FixtureFile>) {
  const root = await projectRoot(files);
  const dir = await tempDir("store");
  const index: SearchIndex = await openProject({ root, dir });
  return { root, dir, index };
}

describe("an in term over several source values", () => {
  let p: Awaited<ReturnType<typeof project>>;
  before(async () => {
    const files: Record<string, FixtureFile> = {};
    // 300 documents that all outrank the others for "rock".
    for (let i = 0; i < 300; i++) {
      files[`pick/rock-${i}.png`] = { caption: "rock", card: { text: "rock" } };
    }
    for (let i = 0; i < 3; i++) {
      files[`candidate/stone-${i}.png`] = {
        caption: "a mossy stone",
        card: { text: "a mossy stone" },
      };
    }
    p = await project(files);
  });
  after(async () => {
    await p.index.close();
    await cleanup(p.root, p.dir);
  });

  it("draws every ranking's pool from the requested sources", async () => {
    const r = await p.index.find({
      words: "rock",
      filter: [{ field: "source", op: "in", value: ["candidate", "folder"] }],
      limit: 5,
    });
    assert.deepEqual(r.hits.map((h) => h.id).sort(), [
      "candidate/stone-0",
      "candidate/stone-1",
      "candidate/stone-2",
    ]);
    const both = await p.index.find({
      words: "rock",
      filter: [{ field: "source", op: "in", value: ["candidate", "pick"] }],
      limit: 400,
    });
    assert.equal(both.hits.length, 303);
  });
});

describe("< and > on version values", () => {
  let p: Awaited<ReturnType<typeof project>>;
  const numbered = Array.from({ length: 10 }, (_, i) => String(i + 1));
  before(async () => {
    const files: Record<string, FixtureFile> = {};
    for (const b of numbered) {
      files[`pick/n-${b}.png`] = { caption: `crate ${b}`, card: { kind: "num", release: b } };
    }
    for (const b of ["v2", "v3", "v10", "v11"]) {
      files[`pick/${b}.png`] = { caption: `barrel ${b}`, card: { kind: "v", release: b } };
    }
    p = await project(files);
  });
  after(async () => {
    await p.index.close();
    await cleanup(p.root, p.dir);
  });

  const releases = async (where: string[]) =>
    (await p.index.find({ where, limit: 50 })).hits
      .map((h) => h.fields.release as string)
      .sort((a, b) => a.localeCompare(b, "en", { numeric: true }));

  it("release<10 keeps every release from 1 to 9", async () => {
    assert.deepEqual(await releases(["kind=num", "release<10"]), numbered.slice(0, 9));
    assert.deepEqual(await releases(["kind=num", "release>9"]), ["10"]);
  });

  it("release<v3 does not count v10 and v11 as older", async () => {
    assert.deepEqual(await releases(["kind=v", "release<v3"]), ["v2"]);
    assert.deepEqual(await releases(["kind=v", "release>v3"]), ["v10", "v11"]);
  });

  it("a bound no value passes keeps no row", async () => {
    assert.deepEqual(await releases(["kind=v", "release<v1"]), []);
  });
});
