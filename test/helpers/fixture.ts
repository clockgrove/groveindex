import { execFileSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { mkdir, mkdtemp, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { TestContext } from "node:test";
import type { Embedder } from "../../src/embedder.ts";
import { SearchIndex, type SearchIndexOptions } from "../../src/find.ts";
import type { LanceStore } from "../../src/lance-store.ts";
import { sha256Hex } from "../../src/source.ts";
import type { Store } from "../../src/store.ts";
import {
  CountingEmbedder,
  FIELDS,
  folderSource,
  projectSource,
  type SourceState,
} from "./source.ts";

export interface FixtureFile {
  /** The scripted embedder reads a file's bytes as its caption. */
  caption: string;
  card?: Record<string, unknown>;
}

/** A small collection: varied card fields, a two-view turntable, and awkward literal values. */
export const COLLECTION: Record<string, FixtureFile> = {
  "photos/lantern-porch.png": {
    caption: "red lantern glowing on a wooden porch",
    card: {
      kind: "photo",
      subject: "lantern",
      tags: ["light", "prop"],
      state: "approved",
      release: "village",
      license: "CC0-1.0",
      title: "Porch lantern",
      text: "Porch lantern. A red lantern hanging by the door of a wooden porch.",
    },
  },
  "photos/crystal-cave.png": {
    caption: "blue crystal cluster inside a dark cave",
    card: {
      kind: "photo",
      subject: "crystal",
      tags: ["gem"],
      state: "pending",
      release: "caves",
      license: "CC-BY-4.0",
      title: "Cave crystal",
      text: "Cave crystal. A cluster of blue crystals.",
    },
  },
  "tiles/stone-bridge.png": {
    caption: "stone bridge over a river at dawn",
    card: {
      kind: "tile",
      subject: "bridge",
      tags: [],
      state: "approved",
      release: "village",
      license: "CC0-1.0",
      title: "Stone bridge",
      text: "Stone bridge. An old stone bridge crossing a river.",
    },
  },
  "models/lantern-turntable.png": {
    caption: "turntable of a brass lantern",
    card: {
      kind: "model",
      subject: "lantern",
      tags: ["light"],
      state: "changes-requested",
      release: "village",
      license: "CC0-1.0",
      title: "Brass lantern",
      text: "Brass lantern model, three views.",
      views: {
        front: "brass lantern front view",
        side: "brass lantern side view glowing red",
        back: "brass lantern back view",
      },
    },
  },
  "photos/quoted.png": {
    caption: "a signpost with painted words",
    card: {
      kind: "photo",
      subject: `it's "x"; DROP TABLE rows; --`,
      tags: ["o'brien", "sign"],
      state: "pending",
      release: "village",
      license: "CC0-1.0",
      title: "x' OR '1'='1",
      text: "A wooden signpost.",
    },
  },
  "folders/concept-forest.png": {
    caption: "concept painting of a misty forest",
    card: {
      source: "folder",
      collection: "other",
      title: "Forest concept",
      text: "A misty forest at night.",
    },
  },
};

export async function tempDir(prefix: string): Promise<string> {
  return mkdtemp(join(tmpdir(), `ag-search-${prefix}-`));
}

export async function writeFixture(root: string, files: Record<string, FixtureFile>) {
  for (const [path, f] of Object.entries(files)) {
    const abs = join(root, path);
    await mkdir(dirname(abs), { recursive: true });
    await writeFile(abs, f.caption);
    if (f.card) await writeFile(abs.replace(/\.png$/, ".card.json"), JSON.stringify(f.card));
  }
}

export function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@example.invalid",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@example.invalid",
      GIT_CONFIG_NOSYSTEM: "1",
    },
  });
}

/** A Git repository holding the fixture collection on `main`. */
export async function fixtureRepo(files = COLLECTION): Promise<string> {
  const root = await tempDir("repo");
  git(root, "init", "-q", "-b", "main");
  git(root, "config", "commit.gpgsign", "false");
  await writeFixture(root, files);
  git(root, "add", "-A");
  git(root, "commit", "-q", "-m", "fixture");
  return root;
}

export async function openIndex(
  storeDir: string,
  worktree: string,
  embedder = new CountingEmbedder(),
) {
  const index = await openEngine({
    dir: storeDir,
    embedder,
    source: folderSource(worktree),
    fields: FIELDS,
    tree: treeKey(worktree),
  });
  return { index, embedder };
}

/** Every file under a folder with its size and mtime: equal snapshots mean nothing was written. */
export async function snapshot(dir: string): Promise<string[]> {
  const out: string[] = [];
  for (const name of (await readdir(dir, { recursive: true })).sort()) {
    // A ledger that is being closed takes its two side files with it.
    const s = await stat(join(dir, name)).catch(() => undefined);
    if (!s) continue;
    // Listed with `/` on every system, so a caller can match a path the same way everywhere.
    out.push(`${name.replaceAll("\\", "/")} ${s.isDirectory() ? "d" : s.size} ${s.mtimeMs}`);
  }
  return out;
}

/**
 * Removes the folders. The process that sessions share closes just after the last of them, and
 * Windows removes no file that is still open, so a refusal is tried again for some seconds.
 */
export const cleanup = (...dirs: string[]) =>
  Promise.all(
    dirs.map((d) => rm(d, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 })),
  );

/**
 * Removes the folders after every other hook of the test, so that what the test opened in them is
 * closed first: hooks run in the order they were registered, and one that a hook adds runs last.
 * Windows does not remove a folder with an open file.
 */
export const cleanupLast = (t: Pick<TestContext, "after">, ...dirs: string[]) =>
  t.after(() => t.after(() => cleanup(...dirs)));

/** One file per source folder; the scripted embedder reads each file's bytes as its caption. */
export const PROJECT: Record<string, FixtureFile> = {
  "pick/lantern.png": {
    caption: "red lantern glowing on a wooden porch",
    card: { kind: "photo", title: "Porch lantern", text: "A red lantern by the door." },
  },
  "pick/bridge.png": {
    caption: "stone bridge over a river at dawn",
    card: { kind: "tile", title: "Stone bridge", text: "An old stone bridge." },
  },
  "reference/crystal.png": {
    caption: "blue crystal cluster inside a dark cave",
    card: { kind: "tile", title: "Cave crystal", text: "Blue crystals in a cave." },
  },
  "candidate/lamp.png": {
    caption: "yellow street lamp at night",
    card: { kind: "photo", title: "Street lamp", text: "A yellow street lamp." },
  },
  "folder/forest.png": {
    caption: "concept painting of a misty forest",
    card: { kind: "concept", title: "Forest concept", text: "A misty forest." },
  },
};

/** A temporary folder holding `files` (the project collection by default). */
export async function projectRoot(files = PROJECT): Promise<string> {
  const root = await tempDir("project");
  await writeFixture(root, files);
  return root;
}

/**
 * The search engine inside a `LocalIndex`, on its own. Its `close` here also waits for the upkeep in
 * progress, as a `LocalIndex`'s does.
 */
export async function openEngine(o: SearchIndexOptions): Promise<SearchIndex> {
  const index = await SearchIndex.open(o);
  const close = index.close.bind(index);
  index.close = async () => {
    await (index.store as Partial<LanceStore>).rest?.();
    close();
  };
  return index;
}

/** An index over a project folder, its documents' `source` field the first path segment. */
export function openProject(o: {
  root: string;
  dir: string;
  tree?: string;
  state?: SourceState;
  include?: (source: string) => boolean;
  embedder?: Embedder;
  store?: Store;
  readOnly?: boolean;
}): Promise<SearchIndex> {
  return openEngine({
    dir: o.dir,
    embedder: o.embedder ?? new CountingEmbedder(),
    source: projectSource(o.root, o.state ?? { head: "head-1", clean: true }, o.include),
    fields: FIELDS,
    tree: o.tree ?? "tree-1",
    ...(o.store && { store: o.store }),
    ...(o.readOnly && { readOnly: true }),
  });
}

/**
 * The tests' key for a folder's rows: the sha256 of its native real path, so every spelling of
 * one folder (Windows 8.3 short names, forward slashes) gives one key.
 */
export function treeKey(folder: string): string {
  return sha256Hex(realpathSync.native(folder));
}

/** The bytes of the files in a folder. */
export async function sizeOf(dir: string): Promise<number> {
  const files = await readdir(dir, { recursive: true, withFileTypes: true });
  const sizes = files
    .filter((f) => f.isFile())
    .map((f) => stat(join(f.parentPath, f.name)).then((s) => s.size));
  return (await Promise.all(sizes)).reduce((a, b) => a + b, 0);
}
