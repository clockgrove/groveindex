import assert from "node:assert/strict";
import { renameSync, rmSync, symlinkSync } from "node:fs";
import {
  appendFile,
  chmod,
  lstat,
  mkdir,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { after, describe, it } from "node:test";
import { pathToFileURL } from "node:url";
import { syncSource } from "../../src/sync-source.ts";
import { GroveIndexError } from "../../src/errors.ts";
import { FOLDER_FIELDS, folderSource, resolveInside } from "../../src/folder.ts";
import { insideFolder } from "../../src/inside.ts";
import { LocalIndex } from "../../src/local.ts";
import { ScriptedEmbedder } from "../../src/scripted.ts";
import { sha256Hex } from "../../src/source.ts";
import { cleanup, tempDir } from "../helpers/fixture.ts";
import { PNG } from "../helpers/hosted.ts";

const pointer = `version https://git-lfs.github.com/spec/v1\noid sha256:${sha256Hex(PNG)}\nsize ${PNG.length}\n`;
const dirs: string[] = [];
async function folder(files: Record<string, string>): Promise<string> {
  const root = await tempDir("folder");
  dirs.push(root);
  for (const [path, content] of Object.entries(files)) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), content);
  }
  return root;
}

describe("a plain folder as a source", () => {
  after(() => cleanup(...dirs));

  it("lists nested files by relative path with folder, name, ext and size fields", async () => {
    const root = await folder({
      "top.txt": "hello",
      "lamps/red-lantern.PNG": "red lantern glowing",
      "lamps/deep/noext": "x",
    });
    const docs = await folderSource(root).list();
    assert.deepEqual(
      docs.map((d) => d.id),
      ["lamps/deep/noext", "lamps/red-lantern.PNG", "top.txt"],
    );
    const lantern = docs[1];
    assert.equal(lantern?.path, "lamps/red-lantern.PNG");
    assert.equal(lantern?.uri, pathToFileURL(join(root, "lamps", "red-lantern.PNG")).href);
    assert.match(lantern?.version ?? "", /^19:\d+(\.\d+)?$/);
    assert.deepEqual(lantern?.fields, {
      folder: "lamps",
      name: "red-lantern.PNG",
      ext: "png",
      size: 19,
      media: "image",
    });
    assert.deepEqual(docs[0]?.fields, {
      folder: "lamps/deep",
      name: "noext",
      ext: "",
      size: 1,
      media: "text",
    });
    assert.deepEqual(docs[2]?.fields, {
      folder: "",
      name: "top.txt",
      ext: "txt",
      size: 5,
      media: "text",
    });
  });

  it("skips hidden files and folders, including the index folder", async () => {
    const root = await folder({
      "a.png": "a",
      ".hidden": "h",
      ".gidx/data": "d",
      "b/.c/x.png": "x",
    });
    const real = await folder({ "t.png": "t" });
    await symlink(real, join(root, "link"), "dir").catch(() => {});
    const docs = await folderSource(root).list();
    assert.deepEqual(
      docs.map((d) => d.id),
      ["a.png"],
    );
  });

  it("reports a file that is gone, or no longer that file, as changed", async () => {
    const files = { "sub/note.md": "a red lantern", "boat.png": "a green boat" };
    const other = await folder({ "note.md": "another note", "boat.png": "another boat" });
    const move = (from: string) => rename(from, `${from}.kept`);
    const cases: Record<string, (root: string) => Promise<unknown>> = {
      gone: (root) => Promise.all(Object.keys(files).map((f) => rm(join(root, f)))),
      link: async (root) => {
        for (const f of Object.keys(files)) {
          await move(join(root, f));
          await symlink(join(other, basename(f)), join(root, f));
        }
      },
      folder: async (root) => {
        await move(join(root, "sub"));
        await symlink(other, join(root, "sub"));
        await rm(join(root, "boat.png"));
      },
    };
    for (const [name, replace] of Object.entries(cases)) {
      const root = await folder(files);
      const source = folderSource(root);
      const docs = await source.list();
      await replace(root);
      for (const doc of docs) {
        const { views, problem } = await source.load(doc);
        assert.deepEqual([views, problem?.code, problem?.again], [[], "decode_failed", true], name);
      }
    }
  });

  it("indexes a file with its text that is written to all the time, or saved by replacing it", async () => {
    const root = await folder({ "log.md": "lantern\n", "note.md": "a green boat" });
    const index = await LocalIndex.open({
      dir: join(root, ".gidx"),
      embedder: new ScriptedEmbedder(),
      fields: FOLDER_FIELDS,
    });
    const source = folderSource(root);
    const list = source.list;
    source.list = async (...args) => {
      const docs = await list(...args);
      await writeFile(join(root, "saved"), "a blue harbour");
      await rename(join(root, "saved"), join(root, "note.md"));
      return docs;
    };
    let writing = true;
    const writer = (async () => {
      while (writing) {
        await appendFile(join(root, "log.md"), "lantern\n");
        await new Promise((resolve) => setImmediate(resolve));
      }
    })();
    try {
      const { unread } = await syncSource(index, source);
      assert.equal(unread, undefined);
      assert.equal((await index.find({ words: "lantern" })).hits[0]?.id, "log.md");
      assert.equal((await index.find({ words: "blue harbour" })).hits[0]?.id, "note.md");
    } finally {
      writing = false;
      await writer;
      await index.close();
    }
  });

  it("keeps the text of a document whose file cannot be read this time", async () => {
    const root = await folder({ "note.md": "a red lantern", "other.md": "a green boat" });
    const index = await LocalIndex.open({
      dir: join(root, ".gidx"),
      embedder: new ScriptedEmbedder(),
      fields: FOLDER_FIELDS,
    });
    try {
      await syncSource(index, folderSource(root));
      await writeFile(join(root, "note.md"), "a blue harbour");
      await writeFile(join(root, "other.md"), "a green boat at sea");
      const source = folderSource(root);
      const load = source.load;
      source.load = async (doc, model) => {
        if (doc.id === "note.md") await rename(join(root, doc.id), join(root, ".away"));
        return load(doc, model);
      };
      const { unread, written } = await syncSource(index, source);
      assert.deepEqual([unread?.map((u) => u.id), written], [["note.md"], 1]);
      assert.equal((await index.find({ words: "red lantern" })).hits[0]?.id, "note.md");

      await rename(join(root, ".away"), join(root, "note.md"));
      assert.equal((await syncSource(index, folderSource(root))).written, 1);
      assert.equal((await index.find({ words: "blue harbour" })).hits[0]?.id, "note.md");
    } finally {
      await index.close();
    }
  });

  it("lists on when a file can't be read, and keeps what the index has of it", async (t) => {
    if (process.getuid?.() === 0 || process.platform === "win32")
      return t.skip("needs a file it can't read");
    const root = await folder({ "note.md": "a red lantern", "other.md": "a green boat" });
    const index = await LocalIndex.open({
      dir: join(root, ".gidx"),
      embedder: new ScriptedEmbedder(),
      fields: FOLDER_FIELDS,
    });
    try {
      await syncSource(index, folderSource(root));
      for (const name of ["note.md", "new.md"]) {
        await writeFile(join(root, name), "a blue harbour");
        await chmod(join(root, name), 0);
      }
      const { unread } = await syncSource(index, folderSource(root));
      assert.deepEqual(unread?.map((u) => u.id).sort(), ["new.md", "note.md"]);
      assert.equal((await index.find({ words: "red lantern" })).hits[0]?.id, "note.md");

      for (const name of ["note.md", "new.md"]) await chmod(join(root, name), 0o600);
      const next = await syncSource(index, folderSource(root));
      assert.deepEqual([next.written, next.unread], [2, undefined]);
    } finally {
      await index.close();
    }
  });

  it("passes over a subfolder that is gone or replaced while the folder is listed", async () => {
    const other = await folder({ "else.md": "another note" });
    const root = await folder({
      "a.md": "a",
      ".a.md.public.json": "{",
      "gone/b.md": "b",
      "sub/c.md": "c",
      "z.md": "z",
    });
    // The first file's sidecar is reported once the top folder has been read.
    const docs = await folderSource(root).list(undefined, () => {
      rmSync(join(root, "gone"), { recursive: true });
      renameSync(join(root, "sub"), join(root, ".sub"));
      symlinkSync(other, join(root, "sub"));
    });
    assert.deepEqual(
      docs.map((d) => d.id),
      ["a.md", "z.md"],
    );
  });

  it("lists the subfolder that it opened, not one put in its place meanwhile", {
    skip: process.platform !== "linux" && "a folder can be listed through its handle on Linux only",
  }, async () => {
    const other = await folder({ "z.png": "another note", "more.png": "more" });
    const root = await folder({ "sub/z.png": "z" });
    const sub = join(root, "sub");
    const real = await realpath(root);
    const names = await insideFolder(sub, real, async ({ entries, at }) => {
      renameSync(sub, join(root, ".sub"));
      symlinkSync(other, sub);
      assert.equal((await lstat(join(sub, "z.png"))).size, 12);
      assert.equal((await lstat(at("z.png"))).size, 1);
      await assert.rejects(lstat(at("more.png")), { code: "ENOENT" });
      return entries.map((e) => e.name);
    });
    assert.deepEqual(names, ["z.png"]);
    // The link itself, and a folder reached through it.
    assert.deepEqual(await insideFolder(sub, real, async (l) => l.entries), []);
    await mkdir(join(other, "deep"));
    await writeFile(join(other, "deep", "a.md"), "a");
    assert.deepEqual(await insideFolder(join(sub, "deep"), real, async (l) => l.entries), []);
    assert.deepEqual(await folderSource(root).hidden!(), { files: 0, folders: 1 });
  });

  it("reports Git LFS pointers without indexing or embedding them", async () => {
    const root = await folder({
      "photos/a.png": pointer,
      "notes.txt": pointer.replaceAll("\n", "\r\n"),
    });
    const index = await LocalIndex.open({
      dir: join(root, ".gidx"),
      embedder: new ScriptedEmbedder(),
      fields: FOLDER_FIELDS,
    });
    try {
      const result = await syncSource(index, folderSource(root));
      assert.deepEqual(result.leftOut, [
        { path: "notes.txt", reason: "lfs_pointer" },
        { path: "photos/a.png", reason: "lfs_pointer" },
      ]);
      assert.equal(result.written, 0);
      assert.equal(result.embeddedTexts, 0);
      assert.equal(result.embeddedImages, 0);
      assert.equal((await index.status()).documents, 0);
    } finally {
      await index.close();
    }
  });

  it("omits Git LFS pointers with trailing blank lines but keeps trailing prose", async () => {
    const root = await folder({
      "a.txt": `${pointer}\n`,
      "b.txt": `${pointer}\n\n`.replaceAll("\n", "\r\n"),
      "example.txt": `${pointer}\nThis is an example.`,
    });
    const index = await LocalIndex.open({
      dir: join(root, ".gidx"),
      embedder: new ScriptedEmbedder(),
      fields: FOLDER_FIELDS,
    });
    try {
      const result = await syncSource(index, folderSource(root));
      assert.deepEqual(result.leftOut, [
        { path: "a.txt", reason: "lfs_pointer" },
        { path: "b.txt", reason: "lfs_pointer" },
      ]);
      assert.equal(result.written, 1);
      const { hits } = await index.find({ words: "example", limit: 1 });
      assert.equal(hits[0]?.id, "example.txt");
    } finally {
      await index.close();
    }
  });

  it("omits Git LFS pointers that replace files between listing and loading", async () => {
    const root = await folder({ "notes.txt": "notes" });
    await writeFile(join(root, "photo.png"), PNG);
    const index = await LocalIndex.open({
      dir: join(root, ".gidx"),
      embedder: new ScriptedEmbedder(),
      fields: FOLDER_FIELDS,
    });
    try {
      const sync = index.sync.bind(index);
      index.sync = async (request) => {
        const result = await sync(request);
        index.sync = sync;
        await writeFile(join(root, "notes.txt"), pointer);
        await writeFile(join(root, "photo.png"), pointer);
        return result;
      };
      const result = await syncSource(index, folderSource(root), { batch: 1 });
      assert.deepEqual(result.leftOut, [
        { path: "notes.txt", reason: "lfs_pointer" },
        { path: "photo.png", reason: "lfs_pointer" },
      ]);
      assert.equal(result.written, 0);
      assert.equal(result.embeddedTexts, 0);
      assert.equal(result.embeddedImages, 0);
      assert.equal((await index.status()).documents, 0);
    } finally {
      await index.close();
    }
  });

  it("indexes an image on the next sync after its Git LFS pointer is replaced", async () => {
    const path = "a.png";
    const root = await folder({
      [path]: pointer,
    });
    const source = folderSource(root);
    const index = await LocalIndex.open({
      dir: join(root, ".gidx"),
      embedder: new ScriptedEmbedder(),
      fields: FOLDER_FIELDS,
    });
    try {
      assert.equal((await syncSource(index, source)).written, 0);
      await writeFile(join(root, path), PNG);
      const result = await syncSource(index, source);
      assert.equal(result.leftOut, undefined);
      assert.equal(result.written, 1);
      assert.equal(result.embeddedImages, 1);
      const { hits } = await index.find({ words: "a.png", limit: 1 });
      assert.equal(hits[0]?.id, path);
      assert.equal(hits[0]?.fields.media, "image");
    } finally {
      await index.close();
    }
  });

  it("indexes ordinary text mentioning the Git LFS spec URL", async () => {
    const root = await folder({
      "notes.txt": `${pointer}An example for lantern photos.`,
    });
    const index = await LocalIndex.open({
      dir: join(root, ".gidx"),
      embedder: new ScriptedEmbedder(),
      fields: FOLDER_FIELDS,
    });
    try {
      const result = await syncSource(index, folderSource(root));
      assert.equal(result.leftOut, undefined);
      assert.equal(result.written, 1);
      const { hits } = await index.find({ words: "lantern photos", limit: 1 });
      assert.equal(hits[0]?.id, "notes.txt");
      assert.equal(hits[0]?.fields.media, "text");
    } finally {
      await index.close();
    }
  });

  it("adds a saved public image's sidecar to its fields and version", async () => {
    const sidecar = JSON.stringify({
      provider: "unsplash",
      licence: "unsplash",
      attribution: "Photo by A",
      landing: "https://example.test/p",
      other: "dropped",
      creator: 5,
    });
    const root = await folder({
      "public/unsplash/a.jpg": "pixels",
      "public/unsplash/.a.jpg.public.json": sidecar,
      "public/unsplash/b.jpg": "pixels",
    });
    const before = await folderSource(root).list();
    assert.deepEqual(
      before.map((d) => d.id),
      ["public/unsplash/a.jpg", "public/unsplash/b.jpg"],
    );
    assert.deepEqual(before[0]?.fields, {
      folder: "public/unsplash",
      name: "a.jpg",
      ext: "jpg",
      size: 6,
      media: "image",
      provider: "unsplash",
      licence: "unsplash",
      attribution: "Photo by A",
      landing: "https://example.test/p",
    });
    assert.equal(before[1]?.fields?.licence, undefined);
    await writeFile(join(root, "public/unsplash/.a.jpg.public.json"), `${sidecar} `);
    const after = await folderSource(root).list();
    assert.notEqual(after[0]?.version, before[0]?.version);
    assert.equal(after[1]?.version, before[1]?.version);
  });

  it("keeps valid sidecar fields and reports omissions by file", async () => {
    const root = await folder({
      "a.png": "pixels",
      ".a.png.public.json": JSON.stringify({
        title: "Lamp",
        tempo: 124,
        tag: ["one", "two"],
        active: false,
        media: "video",
        "bad key": 4,
        nested: {},
        mixed: ["one", 2],
        empty: null,
      }),
      "b.png": "pixels",
      ".b.png.public.json": "{",
      "c.png": "pixels",
      ".c.png.public.json": "[]",
    });
    const leftOut: unknown[] = [];
    const docs = await folderSource(root, { onLeftOut: (entry) => leftOut.push(entry) }).list();
    assert.deepEqual(
      docs.map((d) => d.id),
      ["a.png", "b.png", "c.png"],
    );
    assert.equal(docs[0]?.fields?.media, "image");
    assert.equal(docs[0]?.fields?.title, "Lamp");
    assert.deepEqual(docs[0]?.sidecar, { tempo: 124, tag: ["one", "two"], active: false });
    assert.deepEqual(leftOut, [
      { id: "a.png", field: "media", reason: "reserved_field" },
      { id: "a.png", field: "bad key", reason: "invalid_field" },
      { id: "a.png", field: "nested", reason: "invalid_value" },
      { id: "a.png", field: "mixed", reason: "invalid_value" },
      { id: "a.png", field: "empty", reason: "invalid_value" },
      { id: "b.png", reason: "invalid_json" },
      { id: "c.png", reason: "invalid_value" },
    ]);
  });

  it("throws on a public sidecar that is not JSON", async () => {
    const root = await folder({
      "public/unsplash/b.jpg": "pixels",
      "public/unsplash/.b.jpg.public.json": "{not json",
    });
    await assert.rejects(folderSource(root).list(), (e: GroveIndexError) => {
      assert.equal(e.code, "invalid_input");
      assert.match(e.message, /\.b\.jpg\.public\.json/);
      return true;
    });
  });

  it("loads a file's bytes as its one view", async () => {
    const root = await folder({ "x/a.png": "pixels" });
    const source = folderSource(root);
    const [doc] = await source.list();
    assert.ok(doc);
    const loaded = await source.load(doc);
    assert.equal(Buffer.from(loaded.bytes).toString(), "pixels");
    assert.equal(loaded.views.length, 1);
    assert.equal(loaded.views[0]?.view, "");
    assert.equal(Buffer.from(loaded.views[0]?.image ?? []).toString(), "pixels");
  });

  it("refuses a folder that is missing or not a folder", async () => {
    const root = await folder({ "f.txt": "x" });
    for (const bad of [join(root, "nope"), join(root, "f.txt")]) {
      await assert.rejects(folderSource(bad).list(), (e: unknown) => {
        assert.ok(e instanceof GroveIndexError);
        assert.equal(e.code, "invalid_input");
        assert.deepEqual(e.details, { folder: bad });
        assert.ok(e.hint);
        return true;
      });
    }
  });

  it("resolves files only inside the folder", async () => {
    const root = await folder({});
    assert.equal(resolveInside(root, "sub/x.png"), join(root, "sub", "x.png"));
    for (const bad of ["../x", "sub/../../x"]) {
      assert.throws(
        () => resolveInside(root, bad),
        (e: unknown) => e instanceof GroveIndexError && e.code === "invalid_input",
      );
    }
  });

  it("is found by words from its content through a local index", async () => {
    const root = await folder({
      "lamps/red-lantern.png": "red lantern glowing",
      "tiles/stone-bridge.png": "stone bridge over a river",
    });
    const index = await LocalIndex.open({
      dir: join(root, ".gidx"),
      embedder: new ScriptedEmbedder(),
      fields: FOLDER_FIELDS,
    });
    try {
      await syncSource(index, folderSource(root));
      const { hits } = await index.find({ words: "red lantern glowing", limit: 1 });
      assert.equal(hits[0]?.id, "lamps/red-lantern.png");
      assert.equal(hits[0]?.fields.folder, "lamps");
    } finally {
      await index.close();
    }
  });
});
