import { bearer, keys as serverKeys } from "../helpers/access.ts";
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import type { FindQuery } from "../../src/contract/find.ts";
import type { Index } from "../../src/contract/index-interface.ts";
import { findAcross } from "../../src/find-across.ts";
import { syncSource } from "../../src/sync-source.ts";
import { LocalIndex } from "../../src/local.ts";
import { openClient } from "../helpers/client.ts";
import { ScriptedEmbedder } from "../../src/scripted.ts";
import { type RunningServer, startServer } from "../../src/server.ts";
import { cleanup, type FixtureFile, PROJECT, projectRoot, tempDir } from "../helpers/fixture.ts";
import { FIELDS, withHead } from "../helpers/source.ts";

const KEY = bearer;
const KEY_VARIABLE = "GROVEINDEX_FIND_ACROSS_ORDER_KEY";
process.env[KEY_VARIABLE] = KEY;

const TWINS: Record<string, FixtureFile> = Object.fromEntries(
  ["zeta", "alpha", "mid", "beta"].map((name) => [
    `twin/${name}.png`,
    {
      caption: "red lantern glowing on a wooden porch",
      card: { kind: "still", title: "Twin lantern", text: "A red lantern by the door." },
    },
  ]),
);

const ARCHIVE: Record<string, FixtureFile> = {
  "archive/moon.png": {
    caption: "pale moon above a frozen lake",
    card: { kind: "tile", title: "Moon", text: "A pale moon." },
  },
};

describe("findAcross over a local and a shared index", () => {
  const dirs: string[] = [];
  const locals: LocalIndex[] = [];
  const servers: RunningServer[] = [];

  async function open(collection: string, files: Record<string, FixtureFile>) {
    const root = await projectRoot(files);
    const dir = await tempDir("across-store");
    dirs.push(root, dir);
    const local = await LocalIndex.open({
      dir,
      collection,
      embedder: new ScriptedEmbedder(),
      fields: FIELDS,
    });
    locals.push(local);
    await syncSource(local, withHead(root));
    return local;
  }

  async function pair(files: Record<string, FixtureFile>, sharedFiles = files) {
    const mine = await open("project", files);
    const theirs = await open("library", sharedFiles);
    const server = await startServer({ indexes: [theirs], keys: serverKeys, host: "127.0.0.1" });
    servers.push(server);
    const shared = await openClient({
      url: server.url,
      keyVariable: KEY_VARIABLE,
      collection: "library",
    });
    return { mine, shared: shared as Index };
  }

  const keys = (hits: { collection: string; id: string }[]) =>
    hits.map((h) => `${h.collection}:${h.id}`);

  const own = async (index: Index, query: FindQuery) =>
    keys((await index.find({ ...query, limit: 100 })).hits);

  after(async () => {
    for (const s of servers) await s.close();
    for (const l of locals) await l.close();
    await cleanup(...dirs);
  });

  const queries: [string, FindQuery][] = [
    ["words", { words: "lantern" }],
    ["words and an example", { words: "lantern", like: { id: "pick/lantern" } }],
  ];

  describe("when both hold the same documents", () => {
    let mine: LocalIndex;
    let shared: Index;
    before(async () => {
      ({ mine, shared } = await pair(PROJECT));
    });

    for (const [name, query] of queries) {
      it(`keeps each index's order and puts the local copy first, the same on every run, for ${name}`, async () => {
        const runs: string[][] = [];
        for (let i = 0; i < 5; i++) {
          runs.push(keys((await findAcross([mine, shared], { ...query, limit: 100 })).hits));
        }
        for (const run of runs) assert.deepEqual(run, runs[0]);
        const merged = runs[0] as string[];
        assert.equal(merged.length, 2 * Object.keys(PROJECT).length);
        for (const [i, key] of merged.entries()) {
          if (key.startsWith("project:")) {
            assert.ok(i < merged.indexOf(key.replace("project:", "library:")));
          }
        }
        if (query.like !== undefined) return;
        for (const [collection, index] of [
          ["project", mine],
          ["library", shared],
        ] as const) {
          assert.deepEqual(
            merged.filter((k) => k.startsWith(`${collection}:`)),
            await own(index, query),
          );
        }
      });
    }
  });

  describe("when documents tie inside an index", () => {
    it("keeps each index's own order among them", async () => {
      const { mine, shared } = await pair(TWINS);
      const query = { words: "lantern" };
      const merged = keys((await findAcross([mine, shared], { ...query, limit: 100 })).hits);
      assert.equal(merged.length, 8);
      assert.deepEqual(
        merged.filter((k) => k.startsWith("project:")),
        await own(mine, query),
      );
      assert.deepEqual(
        merged.filter((k) => k.startsWith("library:")),
        await own(shared, query),
      );
      assert.deepEqual(
        merged.map((k) => k.split(":")[0]),
        [...Array(4).fill("project"), ...Array(4).fill("library")],
      );
    });
  });

  describe("when rankings from different indexes cross", () => {
    it("breaks the fused tie by index, not by collection", async () => {
      const porch: Record<string, FixtureFile> = {
        "one/porch.png": {
          caption: "red lantern glowing on a wooden porch",
          card: { kind: "photo", title: "Porch", text: "A red lantern by the door." },
        },
      };
      const bridge: Record<string, FixtureFile> = {
        "two/bridge.png": {
          caption: "stone bridge over a river at dawn",
          card: { kind: "tile", title: "Bridge", text: "An old stone bridge." },
        },
      };
      const { mine, shared } = await pair(porch, bridge);
      const query = { words: "red lantern porch", like: { id: "two/bridge" }, limit: 100 };
      const runs: string[][] = [];
      for (let i = 0; i < 5; i++) runs.push(keys((await findAcross([mine, shared], query)).hits));
      for (const run of runs) assert.deepEqual(run, runs[0]);
      assert.deepEqual(runs[0], ["project:one/porch", "library:two/bridge"]);
      const reversed = keys((await findAcross([shared, mine], query)).hits);
      assert.deepEqual(reversed, ["library:two/bridge", "project:one/porch"]);
    });
  });

  describe("when only one index has hits", () => {
    it("matches that index's own order", async () => {
      const { mine, shared } = await pair({ ...PROJECT, ...TWINS }, ARCHIVE);
      for (const [, query] of queries) {
        const full = { ...query, where: "kind=still", limit: 100 };
        const merged = keys((await findAcross([mine, shared], full)).hits);
        assert.deepEqual(merged, await own(mine, full));
        assert.ok(merged.length > 1);
        const reversed = keys((await findAcross([shared, mine], full)).hits);
        assert.deepEqual(reversed, merged);
      }
    });

    it("matches the shared index's order when only it has hits", async () => {
      const { mine, shared } = await pair(ARCHIVE, { ...PROJECT, ...TWINS });
      for (const [, query] of queries) {
        const full = { ...query, where: "kind=still", limit: 100 };
        const merged = keys((await findAcross([mine, shared], full)).hits);
        assert.deepEqual(merged, await own(shared, full));
        assert.ok(merged.length > 1);
      }
    });
  });
});
