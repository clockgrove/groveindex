import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, it } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { main } from "../../src/cli.ts";
import {
  ScriptedAudioEmbedder,
  ScriptedEmbedder,
  ScriptedTranscriber,
} from "../../src/scripted.ts";
import { defaultSpeechModel } from "../../src/speech.ts";
import type { AudioInput } from "../../src/transcriber.ts";
import { GroveIndexError } from "../../src/errors.ts";
import { folderSource } from "../../src/folder.ts";
import { syncSource } from "../../src/index.ts";
import { waitForJob } from "../../src/portable.ts";
import { LocalIndex } from "../../src/local.ts";
import { createMcpServer, sandboxesStdio } from "../../src/mcp.ts";
import { closeIndex, openSurfaceIndex } from "../../src/surface.ts";
import { serverScope } from "../../src/sandbox.ts";
import { cleanup, tempDir } from "../helpers/fixture.ts";
import { spokenWav } from "../helpers/wav.ts";

const dirs: string[] = [];
async function dir(name: string): Promise<string> {
  const d = await tempDir(name);
  dirs.push(d);
  return d;
}
after(() => cleanup(...dirs));

const stream = (at: number, size: number) => {
  const bytes = new Uint8Array(at + size * 3);
  for (let i = at; i < bytes.length; i += size) bytes[i] = 0x47;
  return bytes;
};

async function mixedFolder(): Promise<string> {
  const root = await dir("unread");
  await mkdir(join(root, "src"));
  await writeFile(join(root, "src/lantern.ts"), 'export const lantern: string = "copper";\n');
  await writeFile(join(root, "src/module.mts"), 'export const kind = "bronze";\n');
  await writeFile(join(root, "broken.wav"), spokenWav("hello", { leadS: 1 }).subarray(0, 30));
  await writeFile(join(root, "blob.bin"), Uint8Array.of(0, 1, 2, 3));
  await writeFile(join(root, "notes.md"), "# Notes\n\nA granite bridge.\n");
  return root;
}

it("lists a transport stream as video and TypeScript as text", async () => {
  const root = await mixedFolder();
  await writeFile(join(root, "clip.ts"), stream(0, 188));
  const docs = await folderSource(root, { env: { PATH: "" } }).list();
  const media = Object.fromEntries(docs.map((d) => [d.id, d.fields?.media]));
  assert.equal(media["clip.ts"], "video");
  assert.equal(media["src/lantern.ts"], "text");
  assert.equal(media["src/module.mts"], "text");
});

it("indexes every other file, and names the ones it could not read", async () => {
  const root = await mixedFolder();
  const index = await LocalIndex.open({
    dir: await dir("unread-index"),
    embedder: new ScriptedEmbedder(),
    fields: { folder: "string", name: "string", ext: "string", size: "number", media: "string" },
  });
  try {
    const source = folderSource(root, { env: { PATH: "" } });
    const result = await syncSource(index, source);
    assert.equal(result.written, 5);
    assert.deepEqual((result.unread ?? []).map(({ id, code }) => [id, code]).sort(), [
      ["blob.bin", "unsupported_media"],
      ["broken.wav", "decode_failed"],
    ]);
    assert.ok(result.unread?.every(({ message }) => message.length > 0));
    for (const [words, id] of [
      ["copper", "src/lantern.ts"],
      ["bronze", "src/module.mts"],
      ["granite", "notes.md"],
      ["broken", "broken.wav"],
    ] as const) {
      const { hits } = await index.find({ words, limit: 1 });
      assert.equal(hits[0]?.id, id, words);
    }
  } finally {
    await index.close();
  }
});

it("an image the embedder cannot decode leaves the others embedded", async () => {
  const root = await dir("unread-images");
  for (const name of ["a.png", "bad.png", "c.png"]) await writeFile(join(root, name), name);
  class Decoding extends ScriptedEmbedder {
    override embedImages(images: Uint8Array[]) {
      const image = images.findIndex((bytes) => Buffer.from(bytes).toString() === "bad.png");
      if (image >= 0)
        throw new GroveIndexError("decode_failed", "The image could not be decoded.", {
          details: { image },
        });
      return super.embedImages(images);
    }
  }
  const index = await LocalIndex.open({
    dir: await dir("unread-images-index"),
    embedder: new Decoding(),
    fields: { folder: "string", name: "string", ext: "string", size: "number", media: "string" },
  });
  try {
    const result = await syncSource(index, folderSource(root, { env: { PATH: "" } }));
    assert.equal(result.written, 3);
    assert.equal(result.embeddedImages, 2);
    assert.deepEqual(result.unread, [
      { id: "bad.png", code: "decode_failed", message: "The image could not be decoded." },
    ]);
  } finally {
    await index.close();
  }
});

it("speech in a language the model does not know is left out and reported, not indexed as wrong text", async () => {
  const root = await dir("unread-language");
  await writeFile(join(root, "talk.wav"), spokenWav("wrong words"));
  await writeFile(join(root, "ours.wav"), spokenWav("copper lantern"));
  class Unsure extends ScriptedTranscriber {
    override readonly id = defaultSpeechModel as never;
    override async transcribe(audio: AudioInput) {
      const heard = await super.transcribe(audio);
      const unsure = heard.segments.some(({ text }) => text.includes("wrong"));
      const warnings = unsure ? [{ code: "language_unsupported" as const, message: "unsure" }] : [];
      return { ...heard, warnings };
    }
  }
  const index = await LocalIndex.open({
    dir: await dir("unread-language-index"),
    embedder: new ScriptedEmbedder(),
    spaces: [new ScriptedAudioEmbedder(512)],
    transcriber: new Unsure(),
    fields: { folder: "string", name: "string", ext: "string", size: "number", media: "string" },
  });
  try {
    const result = await syncSource(index, folderSource(root));
    assert.equal(result.written, 2);
    assert.equal(result.embeddedAudio, 2, "its sound is still searchable");
    assert.deepEqual(
      result.unread?.map(({ id, code }) => [id, code]),
      [["talk.wav", "unsupported_media"]],
    );
    const [first] = result.unread ?? [];
    assert.match(
      first?.message ?? "",
      /other European languages.*gidx setup --speech parakeet-tdt-0\.6b-v3/,
    );
    assert.match(
      first?.message ?? "",
      /For the rest.*gidx setup --speech whisper-large-v3-turbo`, then `gidx index`/,
    );
    assert.ok((first?.message.length ?? 0) < 200, "the command line shows it whole");
    const kinds = async (words: string, id: string) =>
      (await index.find({ words, passages: 5 })).hits
        .filter((h) => h.id === id)
        .flatMap((h) => [h.media, ...(h.passages ?? []).map((p) => p.media)]);
    assert.ok((await kinds("copper lantern", "ours.wav")).includes("transcript"));
    assert.ok(!(await kinds("wrong words", "talk.wav")).includes("transcript"));
    assert.ok((await kinds("talk", "talk.wav")).length > 0, "found by its name");
    const bytes = Buffer.from(spokenWav("wrong words")).toString("base64");
    await assert.rejects(index.put({ id: "pushed", bytes, mediaType: "audio/wav" }), {
      code: "unsupported_media",
      details: { reason: "language_unsupported", transcriber: defaultSpeechModel },
    });
    const { job } = await index.submit({
      documents: { id: "queued", bytes, mediaType: "audio/wav" },
    });
    const failed = await waitForJob(index, job);
    assert.equal(failed.outcome, "failed");
    assert.deepEqual(failed.errors, [
      { id: "queued", error: { code: "unsupported_media", message: first?.message } },
    ]);
  } finally {
    await index.close();
  }
});

it("speech that may be missing some words is indexed and reported", async () => {
  const root = await dir("unread-missing");
  await writeFile(join(root, "talk.wav"), spokenWav("copper lantern"));
  class Lossy extends ScriptedTranscriber {
    override async transcribe(audio: AudioInput) {
      const heard = await super.transcribe(audio);
      const warnings = [{ code: "speech_may_be_missing" as const, message: "Some may be missing" }];
      return { ...heard, warnings };
    }
  }
  const index = await LocalIndex.open({
    dir: await dir("unread-missing-index"),
    embedder: new ScriptedEmbedder(),
    transcriber: new Lossy(),
    fields: { folder: "string", name: "string", ext: "string", size: "number", media: "string" },
  });
  try {
    const result = await syncSource(index, folderSource(root));
    assert.deepEqual(result.unread, [
      { id: "talk.wav", code: "decode_failed", message: "Some may be missing." },
    ]);
    const [hit] = (await index.find({ words: "copper lantern", limit: 1 })).hits;
    assert.equal(hit?.media, "transcript");
  } finally {
    await index.close();
  }
});

it("gidx index prints the files it could not read", async () => {
  const root = await mixedFolder();
  let out = "";
  const code = await main(["--folder", root, "--embedder", "scripted", "index"], {
    stdout: (s: string) => (out += s),
    stderr: (s: string) => (out += s),
  });
  assert.equal(code, 0, out);
  assert.match(out, /2 not fully read:/);
  assert.match(out, /not fully read: broken\.wav \(/);
});

it("a file unread because the sandbox could not start is read by the next run", async () => {
  const root = await dir("unread-sandbox");
  const stateDir = await dir("unread-sandbox-state");
  await writeFile(join(root, "notes.md"), "# Notes\n\nA granite bridge.\n");
  const index = await LocalIndex.open({
    dir: await dir("unread-sandbox-index"),
    embedder: new ScriptedEmbedder(),
    fields: { folder: "string", name: "string", ext: "string", size: "number", media: "string" },
  });
  const getuid = process.getuid;
  process.getuid = () => 0;
  try {
    const first = await serverScope(() => syncSource(index, folderSource(root, { stateDir })));
    assert.deepEqual(first.unread, [
      {
        id: "notes.md",
        code: "decode_failed",
        message: "Parser sandbox: requires a non-root Linux user",
      },
    ]);
  } finally {
    process.getuid = getuid!;
  }
  try {
    const second = await syncSource(index, folderSource(root, { stateDir }));
    assert.equal(second.unread, undefined);
    assert.equal(second.written, 1);
    const { hits } = await index.find({ words: "granite", limit: 1 });
    assert.equal(hits[0]?.id, "notes.md");
  } finally {
    await index.close();
  }
});

it("only Linux sandboxes MCP over stdio", () => {
  assert.equal(sandboxesStdio("linux"), true);
  assert.equal(sandboxesStdio("darwin"), false);
  assert.equal(sandboxesStdio("win32"), false);
});

it("MCP without a sandbox reads documents, and one that cannot start names what it missed", async () => {
  const getuid = process.getuid;
  process.getuid = () => 0;
  try {
    for (const sandbox of [false, true]) {
      const folder = await dir("unread-mcp");
      const state = await dir("unread-mcp-state");
      await writeFile(join(folder, "notes.md"), "# Notes\n\nA granite bridge.\n");
      const index = await openSurfaceIndex({ folder, embedder: "scripted" });
      const server = createMcpServer({ folder, state, index: async () => index }, { sandbox });
      const [a, b] = InMemoryTransport.createLinkedPair();
      const client = new Client({ name: "test", version: "0" });
      await Promise.all([server.connect(a), client.connect(b)]);
      try {
        const { structuredContent } = await client.callTool({ name: "index", arguments: {} });
        const { unread } = structuredContent as { unread?: { id: string }[] };
        const found = await client.callTool({ name: "find", arguments: { words: "granite" } });
        assert.deepEqual(
          unread?.map(({ id }) => id),
          sandbox ? ["notes.md"] : undefined,
        );
        assert.equal(JSON.stringify(found.structuredContent).includes("granite bridge"), !sandbox);
      } finally {
        await client.close();
        await server.close();
        await closeIndex(index);
      }
    }
  } finally {
    process.getuid = getuid!;
  }
});
