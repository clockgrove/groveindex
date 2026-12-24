import assert from "node:assert/strict";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { pathToFileURL } from "node:url";
import {
  firstRead,
  mergeByScore,
  mixWords,
  rankAcross,
  rankingsFor,
  type SearchIndex,
} from "../src/find.ts";
import { MemoryStore } from "../src/memory-store.ts";
import { openStore } from "../src/open-store.ts";
import { ScriptedEmbedder } from "../src/scripted.ts";
import type { Hit, Row } from "../src/store.ts";
import { cleanup, openProject, projectRoot, tempDir } from "./helpers/fixture.ts";
import { FIELDS } from "./helpers/source.ts";

const vec = (...n: number[]) => Float32Array.from(n);

function row(tree: string, id: string, v: Float32Array, text: string): Row {
  return {
    key: `${tree}:${id}`,
    tree,
    id,
    uri: `doc://${id}`,
    path: `${id}.png`,
    sha256: id,
    view: "",
    viewKind: "image",
    text,
    fields: {},
    vectors: { scripted: v },
  };
}

describe("rankings merged across stores by their own score", () => {
  const embedder = new ScriptedEmbedder();
  const local = new MemoryStore();
  const remote = new MemoryStore();
  const words = vec(1, 0);
  before(async () => {
    // Ten unrelated local rows; thirty relevant remote ones.
    await local.upsert(
      Array.from({ length: 10 }, (_, i) => row("t", `door${i}`, vec(0.05, 1), "wooden door")),
    );
    await remote.upsert(
      Array.from({ length: 30 }, (_, i) => row("t", `rock${i}`, vec(1, 0.01 * i), "mossy rock")),
    );
  });
  const searched = () => [
    { store: local, filter: [] },
    { store: remote, filter: [] },
  ];

  it("lists the relevant remote rows before the unrelated local ones", async () => {
    const ranked = await rankAcross(
      searched(),
      { words: "mossy rock", limit: 20 },
      { words: { scripted: words } },
      {},
      [embedder],
    );
    assert.ok(ranked.slice(0, 20).every((h) => h.row.id.startsWith("rock")));
  });

  it("merges one ranking's lists by score, ties keeping the earlier store first", () => {
    const hit = (id: string, score: number): Hit => ({ row: row("t", id, vec(1, 0), ""), score });
    const a = [hit("a1", 0.5), hit("a2", 0.1)];
    const b = [hit("b1", 0.9), hit("b2", 0.5)];
    assert.deepEqual(
      mergeByScore([a, b]).map((h) => h.row.id),
      ["b1", "a1", "b2", "a2"],
    );
    assert.equal(mergeByScore([a]), a);
  });

  it("answers a single store exactly as the mix of its three lists", async () => {
    const q = { words: "mossy rock", limit: 20 };
    const filter = [{ field: "tree", op: "=" as const, value: "t" }];
    const rankings = rankingsFor([embedder], "mossy rock", { words: { scripted: words } }, 100);
    const lists = await Promise.all(rankings.map((r) => remote.query({ ...r.query, filter })));
    assert.equal(lists.length, 3);
    const got = await rankAcross(
      [{ store: remote, filter }],
      q,
      { words: { scripted: words } },
      {},
      [embedder],
    );
    const { tops } = await firstRead([{ store: remote, filter }], rankings, "mossy rock", {}, 100);
    assert.deepEqual(got, mixWords(lists, rankings, { tops }));
  });
});

describe("find over a shared store", () => {
  const roots: string[] = [];
  const open: SearchIndex[] = [];
  let remoteDir: string;
  const embedder = new ScriptedEmbedder();

  // Ten unrelated local doors and thirty relevant shared rocks.
  const library = async () => {
    const files: Parameters<typeof projectRoot>[0] = {};
    for (let i = 0; i < 10; i++) {
      files[`candidate/door${i}.png`] = {
        caption: `wooden door number ${i}`,
        card: { kind: "photo", title: `Door ${i}`, text: "A wooden door." },
      };
    }
    for (let i = 0; i < 30; i++) {
      files[`pick/rock${i}.png`] = {
        caption: `mossy rock number ${i}`,
        card: { kind: "tile", title: `Rock ${i}`, text: "A mossy rock." },
      };
    }
    const root = await projectRoot(files);
    roots.push(root);
    return root;
  };
  const opened = async (ix: Promise<SearchIndex>) => {
    const index = await ix;
    open.push(index);
    return index;
  };

  before(async () => {
    remoteDir = join(await tempDir("remote-rank"), "remote");
  });
  after(async () => {
    for (const ix of open) ix.close();
    await cleanup(...roots, remoteDir, join(remoteDir, ".."));
  });

  it("find over a shared store puts the relevant remote documents first", async () => {
    const root = await library();
    const store = await openStore(
      { uri: pathToFileURL(remoteDir).href },
      { embedder, fields: FIELDS },
    );
    const lockDir = await tempDir("rank-lock");
    roots.push(lockDir);
    const shared = await opened(
      openProject({ root, dir: lockDir, tree: "t", store, include: (s) => s === "pick" }),
    );
    await shared.index();
    const local = await opened(
      openProject({
        root,
        dir: await tempDir("rank-local"),
        tree: "t",
        include: (s) => s !== "pick",
      }),
    );
    roots.push(local.dir);
    const { hits } = await local.find({ words: "mossy rock", limit: 20 }, { also: [shared] });
    assert.equal(hits.length, 20);
    for (const h of hits) {
      assert.match(h.path, /rock\d+\.png$/, `${h.path} ranked among the relevant rows`);
    }
  });

  it("ranking across a shared store lists the relevant documents in the order one store gives them", async () => {
    const q = { words: "mossy rock", limit: 20 };
    const root = await library();
    const sharedDir = await tempDir("across-shared");
    const localDir = await tempDir("across-local");
    const aloneDir = await tempDir("across-alone");
    roots.push(sharedDir, localDir, aloneDir);
    const shared = await opened(
      openProject({ root, dir: sharedDir, tree: "t", include: (s) => s === "pick" }),
    );
    const local = await opened(
      openProject({ root, dir: localDir, tree: "t", include: (s) => s !== "pick" }),
    );
    const single = await opened(openProject({ root, dir: aloneDir, tree: "t" }));
    await shared.index();
    const across = await local.find(q, { also: [shared] });
    const one = await single.find(q);

    assert.equal(across.hits.length, 20);
    for (const h of across.hits) assert.match(h.id, /^pick\/rock\d+$/);
    assert.deepEqual(
      across.hits.map((h) => h.id),
      one.hits.map((h) => h.id),
    );
  });
});
