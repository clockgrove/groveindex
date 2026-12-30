import { bearer, keys, configFile } from "../helpers/access.ts";
import assert from "node:assert/strict";
import { type ChildProcess, execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { after, before, describe, test } from "node:test";
import { CANARY_TEXT } from "../../src/canary.ts";
import { blobSourceOptions, main } from "../../src/cli.ts";
import { syncSource } from "../../src/sync-source.ts";
import { hostedEmbedder } from "../../src/hosted/embedder.ts";
import type { RouteFactory } from "../../src/hosted/route.ts";
import { LocalIndex } from "../../src/local.ts";
import { MemoryStore } from "../../src/memory-store.ts";
import { ScriptedEmbedder } from "../../src/scripted.ts";
import { type RunningServer, startServer } from "../../src/server.ts";
import type { Source } from "../../src/source.ts";
import { defaultSpeechModel, speechModel } from "../../src/speech.ts";
import { cleanup, tempDir } from "../helpers/fixture.ts";
import { videoStandIn } from "../helpers/video.ts";
import { spokenWav } from "../helpers/wav.ts";

const ROOT = join(import.meta.dirname, "../..");
const KEY_VAR = "GIDX_TEST_KEY";
const env = { ...process.env, [KEY_VAR]: bearer };

interface Run {
  code: number;
  stdout: string;
  stderr: string;
}

const gidx = (args: string[], extraEnv: Record<string, string> = {}): Promise<Run> =>
  new Promise((resolve) => {
    execFile(
      process.execPath,
      ["src/cli.ts", ...args],
      { cwd: ROOT, env: { ...env, ...extraEnv } },
      (error, stdout, stderr) => {
        const code = error === null ? 0 : typeof error.code === "number" ? error.code : 1;
        resolve({ code, stdout, stderr });
      },
    );
  });

type Out = {
  written: number;
  removed: number;
  hits: { id: string }[];
  members: number;
  ranking: { id: string }[];
  documents: number;
  collection: string;
  fresh: boolean;
  backend: string;
};

const json = async (args: string[], extraEnv?: Record<string, string>): Promise<Out> => {
  const r = await gidx([...args, "--json"], extraEnv);
  assert.equal(r.code, 0, r.stderr);
  return JSON.parse(r.stdout);
};

const FILES: Record<string, string> = {
  "lamps/red-lantern.png": "red lantern glowing on a wooden porch",
  "lamps/blue-lamp.png": "blue lamp glowing beside a bed",
  "caves/crystal.jpg": "blue crystal cluster inside a dark cave",
  "bridge.png": "old stone bridge over a river",
  "outlier.png": "zebra zebra zebra",
};

async function makeFolder(): Promise<string> {
  const dir = await tempDir("cli");
  for (const [path, text] of Object.entries(FILES)) {
    await mkdir(dirname(join(dir, path)), { recursive: true });
    await writeFile(join(dir, path), text);
  }
  return dir;
}

const common = (folder: string) => ["--folder", folder, "--embedder", "scripted"];

describe("gidx over a folder with audio", () => {
  let folder: string;
  before(async () => {
    folder = await makeFolder();
    await writeFile(
      join(folder, "talk.wav"),
      spokenWav("birdsong chirp\nhello grove", { leadS: 12 }),
    );
  });
  after(() => cleanup(folder));

  test("find shows the moment on each audio hit", async () => {
    const c = common(folder);
    const indexed = await gidx(["index", ...c]);
    assert.equal(indexed.code, 0, indexed.stderr);
    assert.match(indexed.stdout, /\d+ audio windows/);

    const found = await gidx(["find", "hello", "grove", ...c]);
    assert.equal(found.code, 0, found.stderr);
    assert.match(found.stdout, /^\d+\. talk\.wav {2}\S+ {2}\w+ \d+:\d\d\.\d–\d+:\d\d\.\d$/m);

    const hits = (await json(["find", "hello", "grove", ...c])).hits as {
      id: string;
      anchor?: { startS: number; endS: number };
    }[];
    const hit = hits.find((h) => h.id === "talk.wav");
    assert.equal(typeof hit?.anchor?.startS, "number");
    assert.equal(typeof hit?.anchor?.endS, "number");

    const like = await gidx(["find", "--like", join(folder, "talk.wav"), ...c, "--json"]);
    assert.equal(like.code, 0, like.stderr);
    const first = JSON.parse(like.stdout).hits[0];
    assert.equal(first.id, "talk.wav");
    assert.equal(first.media, "audio");
    assert.equal(typeof first.anchor.startS, "number");
    assert.equal(typeof first.anchor.endS, "number");
  });

  test("status reports each baseline piece, installed or missing", async () => {
    const models = await tempDir("cli-models");
    try {
      const args = ["status", ...common(folder), "--models", models];
      const s = JSON.parse((await gidx([...args, "--json"])).stdout);
      assert.equal(s.baseline.ready, false);
      assert.deepEqual(Object.keys(s.baseline.pieces), [
        "siglip2",
        "text",
        "reranker",
        "clap",
        "speech",
        "ffmpeg",
        "browser",
      ]);
      for (const p of Object.values(s.baseline.pieces) as { installed: boolean }[]) {
        assert.equal(p.installed, false);
      }
      const r = await gidx(args);
      assert.match(r.stdout, /^local text: Bekko text model [0-9a-f]{40}$/m);
      for (const name of ["siglip2", "text", "reranker", "clap", "speech", "ffmpeg", "browser"]) {
        assert.match(r.stdout, new RegExp(`^baseline ${name}: missing \\(run gidx setup\\)$`, "m"));
      }
    } finally {
      await cleanup(models);
    }
  });

  test("status reports a missing FFmpeg and the built-in WAV decoder", async () => {
    const r = await gidx(["status", ...common(folder), "--ffmpeg", join(folder, "no-ffmpeg")]);
    assert.equal(r.code, 0, r.stderr);
    assert.match(
      r.stdout,
      /^decoder ffmpeg: missing \(video and every audio format but WAV are indexed by text and fields\)$/m,
    );
    assert.match(r.stdout, /^decoder wav: built in$/m);
  });
});

describe("gidx over a folder with video", () => {
  test("--scene-threshold reaches FFmpeg and an out-of-range value is invalid_input", async () => {
    const folder = await tempDir("cli-video");
    const stand = await videoStandIn({
      "clip.mp4": { durationS: 4, video: true, frames: [{ t: 0, caption: "a red door" }] },
    });
    try {
      await writeFile(join(folder, "clip.mp4"), "video bytes");
      const base = ["index", ...common(folder), "--ffmpeg", stand.ffmpeg];
      const ok = await gidx([...base, "--scene-threshold", "0.35", "--frame-every", "5"]);
      assert.equal(ok.code, 0, ok.stderr);
      const calls = await stand.log();
      const vf = calls.find((a) => a.includes("-vf"));
      assert.ok(vf?.[vf.indexOf("-vf") + 1]?.includes("gt(scene,0.35)"), JSON.stringify(vf));

      for (const bad of ["2", "abc"]) {
        const r = await gidx([...base, "--scene-threshold", bad, "--json"]);
        assert.equal(r.code, 1);
        assert.equal(JSON.parse(r.stderr).error.code, "invalid_input");
      }
    } finally {
      await cleanup(folder, stand.dir);
    }
  });
});

describe("gidx over a local index", () => {
  let folder: string;
  before(async () => {
    folder = await makeFolder();
  });
  after(() => cleanup(folder));

  test("a folder given to index holds its own index", async () => {
    const other = await makeFolder();
    try {
      const indexed = await json(["index", other, "--embedder", "scripted"]);
      assert.equal(indexed.written, 5);
      const status = await json(["status", "--folder", other, "--embedder", "scripted"]);
      assert.equal(status.documents, 5);
    } finally {
      await cleanup(other);
    }
  });

  test("index, find, filter, outliers and status", async () => {
    const c = common(folder);
    const indexed = await json(["index", ...c, "--collection", "pics"]);
    assert.equal(indexed.written, 5);
    assert.equal(indexed.removed, 0);

    const again = await gidx(["index", ...c, "--collection", "pics"]);
    assert.equal(again.code, 0, again.stderr);
    assert.match(again.stdout, /^indexed: 0 written, 0 removed/);

    const words = await json(["find", "red", "lantern", ...c, "--collection", "pics"]);
    assert.equal(words.hits[0]?.id, "lamps/red-lantern.png");

    const like = await json([
      "find",
      "--like",
      join(folder, "caves/crystal.jpg"),
      ...c,
      "--collection",
      "pics",
      "--limit",
      "2",
    ]);
    assert.equal(like.hits[0]?.id, "caves/crystal.jpg");
    assert.equal(like.hits.length, 2);
    const cut = await gidx(["find", "lamp", ...c, "--collection", "pics", "--limit", "1"]);
    assert.match(cut.stdout, /^note: there are more hits; raise --limit\.$/m);

    const both = await json([
      "find",
      "bridge",
      "--like-id",
      "bridge.png",
      ...c,
      "--collection",
      "pics",
    ]);
    assert.equal(both.hits[0]?.id, "bridge.png");

    const jpg = await json(["find", "blue", "--where", "ext=jpg", ...c, "--collection", "pics"]);
    assert.deepEqual(
      jpg.hits.map((h: { id: string }) => h.id),
      ["caves/crystal.jpg"],
    );
    const lamps = await json([
      "find",
      "blue",
      "--where",
      "folder=lamps",
      ...c,
      "--collection",
      "pics",
    ]);
    assert.deepEqual(lamps.hits.map((h: { id: string }) => h.id).sort(), [
      "lamps/blue-lamp.png",
      "lamps/red-lantern.png",
    ]);

    const ids = Object.keys(FILES);
    const ranked = await json(["outliers", ...ids, ...c, "--collection", "pics"]);
    assert.equal(ranked.members, 5);
    assert.equal(ranked.ranking[0]?.id, "outlier.png");

    const status = await json(["status", ...c, "--collection", "pics"]);
    assert.equal(status.documents, 5);
    assert.equal(status.collection, "pics");
    assert.equal(status.fresh, true);
  });

  test("readable output", async () => {
    const c = common(folder);
    const found = await gidx(["find", "red", "lantern", ...c, "--collection", "pics"]);
    assert.equal(found.code, 0, found.stderr);
    assert.match(found.stdout.split("\n")[0] ?? "", /^1\. lamps\/red-lantern\.png {2}\d/);

    const status = await gidx(["status", ...c, "--collection", "pics"]);
    assert.match(status.stdout, /^collection: pics$/m);
    assert.match(status.stdout, /^documents: 5$/m);
    assert.match(status.stdout, /^backend: local$/m);

    const ranked = await gidx(["outliers", ...Object.keys(FILES), ...c, "--collection", "pics"]);
    assert.match(ranked.stdout.split("\n")[0] ?? "", /^outlier\.png {2}\d/);
  });

  test("the collection defaults to the same name on every machine", async () => {
    const other = await tempDir("cli-default");
    try {
      await writeFile(join(other, "a.png"), "a lamp");
      const status = await json(["status", ...common(other)]);
      assert.equal(status.collection, "default");
    } finally {
      await cleanup(other);
    }
  });

  test("failures exit 1 with GroveIndex's code", async () => {
    const c = common(folder);
    const bad = await gidx([
      "find",
      "red",
      "--where",
      "nosuchfield=1",
      ...c,
      "--collection",
      "pics",
      "--json",
    ]);
    assert.equal(bad.code, 1);
    assert.equal(JSON.parse(bad.stderr).error.code, "invalid_input");

    const none = await gidx(["find", ...c, "--collection", "pics"]);
    assert.equal(none.code, 1);
    assert.match(none.stderr, /^error invalid_input: /);

    const missing = await gidx(["find", "--like", join(folder, "no-such.png"), ...c, "--json"]);
    assert.equal(missing.code, 1);
    assert.equal(JSON.parse(missing.stderr).error.code, "invalid_input");

    const unknown = await gidx(["find", "--nonsense", ...c]);
    assert.equal(unknown.code, 1);
    assert.match(unknown.stderr, /^error invalid_input: /);

    const help = await gidx(["--help"]);
    assert.equal(help.code, 0);
    assert.match(help.stdout, /gidx/);
  });
});

describe("gidx against gidx serve", () => {
  let folder: string;
  let server: ChildProcess;
  let url = "";
  before(async () => {
    folder = await makeFolder();
    server = spawn(
      process.execPath,
      ["src/cli.ts", "serve", "--port", "0", ...common(folder), "--config", await configFile()],
      { cwd: ROOT, env },
    );
    url = await new Promise<string>((resolve, reject) => {
      let out = "";
      server.stdout?.on("data", (d: Buffer) => {
        out += d.toString();
        const m = /^GroveIndex server at (\S+)$/m.exec(out);
        if (m?.[1] !== undefined) resolve(m[1]);
      });
      server.once("exit", () => reject(new Error(`server exited: ${out}`)));
    });
  });
  after(async () => {
    const ended = once(server, "exit");
    server.kill("SIGTERM");
    await ended;
    await cleanup(folder);
  });

  test("index, find, outliers and status work remotely", async () => {
    const r = [
      "--server",
      url,
      "--server-key-env",
      KEY_VAR,
      "--folder",
      folder,
      "--embedder",
      "scripted",
    ];
    const indexed = await json(["index", ...r]);
    assert.equal(indexed.written, 5);

    const found = await json(["find", "red", "lantern", ...r]);
    assert.equal(found.hits[0]?.id, "lamps/red-lantern.png");

    const ranked = await json(["outliers", ...Object.keys(FILES), ...r]);
    assert.equal(ranked.ranking[0]?.id, "outlier.png");

    const status = await json(["status", ...r]);
    assert.equal(status.documents, 5);
    assert.equal(status.backend, "server");

    const batch = join(folder, "batch.jsonl");
    await writeFile(
      batch,
      Array.from({ length: 64 }, (_, i) =>
        JSON.stringify({ id: `note-${i}`, markdown: `note ${i}` }),
      ).join("\n"),
    );
    const put = JSON.parse((await gidx(["put", batch, ...r, "--json"])).stdout);
    assert.deepEqual([put.outcome, put.committed], ["committed", 64]);
    const private_ = ["put", "--url", "https://127.0.0.1/a", "--id", "a", "--media-type"];
    const failed = await gidx([...private_, "text/plain", ...r]);
    assert.equal(failed.code, 1);
    assert.match(failed.stdout, /^failed: 0 of 1 indexed, 1 failed\nfailed: a \(/m);
    const id = /^job: (\w+)$/m.exec(failed.stdout)?.[1] ?? "";
    const shown = await gidx(["job", id, ...r, "--json"]);
    assert.equal(shown.code, 0, shown.stderr);
    assert.equal(JSON.parse(shown.stdout).errors[0].id, "a");

    const wrong = await gidx(["status", ...r, "--json"], { [KEY_VAR]: "wrong" });
    assert.equal(wrong.code, 1);
    assert.equal(JSON.parse(wrong.stderr).error.code, "unauthorized");
  });
});

test("a job a command left unfinished continues with gidx job --wait", async () => {
  const folder = await tempDir("cli-job");
  try {
    const local = ["--folder", folder, "--embedder", "scripted"];
    const url = ["--url", "https://127.0.0.1/a", "--id", "a", "--media-type", "text/plain"];
    const { stdout } = await gidx(["put", ...url, "--no-wait", ...local, "--json"]);
    const { job } = JSON.parse(stdout);
    const done = await gidx(["job", job, "--wait", ...local, "--json"]);
    assert.equal(done.code, 1);
    assert.equal(JSON.parse(done.stdout).outcome, "failed");
    const both = await gidx(["job", job, "--pause", "--cancel", ...local]);
    assert.match(both.stderr, /Give one of --pause, --resume and --cancel/);
  } finally {
    await cleanup(folder);
  }
});

describe("gidx against gidx serve with audio", () => {
  let folder: string;
  let server: ChildProcess;
  let url = "";
  before(async () => {
    folder = await tempDir("cli-remote-audio");
    await writeFile(join(folder, "talk.wav"), spokenWav("hello grove", { leadS: 12 }));
    server = spawn(
      process.execPath,
      ["src/cli.ts", "serve", "--port", "0", ...common(folder), "--config", await configFile()],
      { cwd: ROOT, env },
    );
    url = await new Promise<string>((resolve, reject) => {
      let out = "";
      server.stdout?.on("data", (d: Buffer) => {
        out += d.toString();
        const m = /^GroveIndex server at (\S+)$/m.exec(out);
        if (m?.[1] !== undefined) resolve(m[1]);
      });
      server.once("exit", () => reject(new Error(`server exited: ${out}`)));
    });
  });
  after(async () => {
    const ended = once(server, "exit");
    server.kill("SIGTERM");
    await ended;
    await cleanup(folder);
  });

  test("audio windows are sent as WAV, embedded by the server and found by example", async () => {
    const r = [
      "--server",
      url,
      "--server-key-env",
      KEY_VAR,
      "--folder",
      folder,
      "--embedder",
      "scripted",
    ];
    const indexed = await json(["index", ...r]);
    assert.ok(
      Number((indexed as Record<string, unknown>).embeddedAudio) > 0,
      JSON.stringify(indexed),
    );

    const like = await json(["find", "--like", join(folder, "talk.wav"), ...r]);
    const first = (like.hits as { id: string; anchor?: { startS: number } }[])[0];
    assert.equal(first?.id, "talk.wav");
    assert.equal(typeof first?.anchor?.startS, "number");
  });
});

describe("gidx against a remote index with a hosted space", () => {
  const VAR = "GIDX_TEST_HOSTED_KEY";
  const sent: string[] = [];
  const factory: RouteFactory = (ctx) => ({
    async embed(_kind, items) {
      return items.map((item) => {
        const text = String(item);
        sent.push(text);
        const v = new Array<number>(ctx.dimension).fill(0);
        v[text.length % ctx.dimension] = 1;
        return v;
      });
    },
  });
  const texts: Record<string, string> = {
    lantern: "red lantern glowing on a wooden porch",
    crystal: "blue crystal cluster inside a dark cave",
  };
  const source: Source = {
    async list() {
      return Object.entries(texts).map(([id, text]) => ({
        id,
        uri: `doc://${id}`,
        path: `${id}.txt`,
        version: text,
        text,
        fields: {},
      }));
    },
    async load() {
      return { bytes: new Uint8Array([1]), views: [] };
    },
  };
  process.env[VAR] = "sk-test";
  const space = hostedEmbedder(
    {
      route: "openai",
      vendor: "openai",
      model: "text-embedding-3-large",
      key: { keyEnv: VAR },
      retention: "provider-terms",
      countTokens: (t) => t.split(" ").length,
    },
    { factory },
  );
  let dir: string;
  let local: LocalIndex;
  let server: RunningServer;
  before(async () => {
    process.env[KEY_VAR] = bearer;
    dir = await tempDir("cli-hosted");
    const fields = {};
    local = await LocalIndex.open({
      dir,
      collection: "c",
      embedder: new ScriptedEmbedder(16, { paid: true, inputs: ["text"] }),
      spaces: [space],
      fields,
      store: new MemoryStore(),
    });
    await syncSource(local, source);
    server = await startServer({ indexes: [local], keys, host: "127.0.0.1" });
  });
  after(async () => {
    await server.close();
    await local.close();
    await cleanup(dir);
  });

  const run = async (args: string[]) => {
    let stdout = "";
    let stderr = "";
    const code = await main(
      [...args, "--server", server.url, "--server-key-env", KEY_VAR, "--collection", "c"],
      { stdout: (t) => (stdout += t), stderr: (t) => (stderr += t) },
    );
    return { code, stdout, stderr };
  };

  test("plain find sends the words to the hosted space and --no-embed-query does not", async () => {
    sent.length = 0;
    const off = await run(["find", "red", "lantern", "--no-embed-query", "--json"]);
    assert.equal(off.code, 0, off.stderr);
    assert.equal(sent.length, 0);

    const embedded = await run(["find", "red", "lantern", "--json"]);
    assert.equal(embedded.code, 0, embedded.stderr);
    assert.ok(
      sent.some((t) => t.includes("red lantern")),
      JSON.stringify(sent),
    );
  });

  test("status --check-drift reports the hosted space", async () => {
    const r = await run(["status", "--folder", dir, "--check-drift", "--json"]);
    assert.equal(r.code, 0, r.stderr);
    const drift = JSON.parse(r.stdout).drift as { space: string; cosine: number }[];
    assert.equal(drift.length, 1);
    assert.equal(drift[0]?.space, space.id);
    assert.ok(Math.abs((drift[0]?.cosine ?? 0) - 1) < 1e-6);
    assert.ok(sent.includes(CANARY_TEXT));

    const text = await run(["status", "--folder", dir, "--check-drift"]);
    assert.equal(text.code, 0, text.stderr);
    assert.ok(text.stdout.includes(`drift ${space.id}: cosine`), text.stdout);
  });
});

describe("gidx serve blob source flags", () => {
  test("an S3-compatible source with endpoint, region and credentials", () => {
    assert.deepEqual(
      blobSourceOptions({
        blobSource: "s3://media/pfx",
        blobEndpoint: "http://localhost:9000",
        blobRegion: "eu-1",
        blobCredential: ["accessKeyId=AK", "secretAccessKey=SK"],
      }),
      {
        uri: "s3://media/pfx",
        options: { endpoint: "http://localhost:9000", region: "eu-1" },
        credentialsEnv: { accessKeyId: "AK", secretAccessKey: "SK" },
      },
    );
    assert.deepEqual(blobSourceOptions({ blobSource: "/data/blobs" }), { uri: "/data/blobs" });
    assert.equal(blobSourceOptions({}), undefined);
  });

  test("gidx setup takes no target", async () => {
    const r = await gidx(["setup", "audio", "--json"]);
    assert.equal(r.code, 1);
    assert.match(r.stderr, /unknown (argument|option)|too many arguments/i);
  });

  test("--speech names a speech model, and status reports the chosen one's piece", async () => {
    const models = await tempDir("cli-speech");
    const own = await tempDir("cli-speech-folder");
    try {
      const args = ["status", ...common(own), "--models", models, "--json"];
      const bad = await gidx([...args, "--speech", "nope"]);
      assert.equal(bad.code, 1);
      assert.match(bad.stderr, /invalid_input|Unknown speech model "nope"/);
      const usual = JSON.parse((await gidx(args)).stdout).baseline.pieces.speech;
      assert.equal(usual.title, speechModel(defaultSpeechModel).title);
      const whisper = JSON.parse(
        (await gidx([...args, "--speech", "whisper-large-v3-turbo"])).stdout,
      ).baseline.pieces.speech;
      assert.equal(whisper.title, "Whisper large-v3 turbo");
      assert.equal(whisper.version, speechModel("whisper-large-v3-turbo").revision);
      assert.equal(whisper.bytes, speechModel("whisper-large-v3-turbo").bytes);
      assert.equal(whisper.installed, false);
      const shown = (await gidx(args.filter((a) => a !== "--json"))).stdout;
      assert.match(
        shown,
        new RegExp(`^speech model: ${speechModel(defaultSpeechModel).title}$`, "m"),
      );
    } finally {
      await cleanup(models);
      await cleanup(own);
    }
  });

  test("an unknown field, a missing = and flags without a source are invalid_input", () => {
    for (const o of [
      { blobSource: "s3://b", blobCredential: ["password=X"] },
      { blobSource: "s3://b", blobCredential: ["accessKeyId"] },
      { blobSource: "s3://b", blobCredential: ["accessKeyId="] },
      { blobEndpoint: "http://x" },
      { blobRegion: "r" },
      { blobCredential: ["accessKeyId=AK"] },
    ]) {
      assert.throws(
        () => blobSourceOptions(o),
        (e: { code?: string }) => e.code === "invalid_input",
      );
    }
  });

  test("serve --help states the layout", async () => {
    let out = "";
    const io = { stdout: (t: string) => void (out += t), stderr: (t: string) => void (out += t) };
    assert.equal(await main(["serve", "--help"], io), 0);
    assert.match(out, /--blob-source/);
    assert.match(out, /sha256\/<hex>/);
    assert.match(out, /https:\/\//);
    assert.match(out, /s3:\/\//);
  });
});

describe("gidx hosted embedder credentials", () => {
  const EMBEDDER = "openai/openai/text-embedding-3-large";
  const SECRET = "sk-cli-SECRET";
  let preload: string;
  let folder: string;

  before(async () => {
    const dir = await tempDir("cli-hosted");
    preload = join(dir, "no-fetch.mjs");
    await writeFile(
      preload,
      'globalThis.fetch = () => { throw new Error("network request attempted"); };\n',
    );
    folder = join(dir, "empty");
    await mkdir(folder);
  });

  const find = (args: string[], extraEnv: Record<string, string> = {}): Promise<Run> =>
    gidx(["find", "red", ...args], extraEnv);
  const gidx = (args: string[], extraEnv: Record<string, string> = {}): Promise<Run> =>
    new Promise((resolve) => {
      execFile(
        process.execPath,
        [
          "--import",
          pathToFileURL(preload).href,
          "src/cli.ts",
          ...args,
          "--folder",
          folder,
          "--json",
        ],
        { cwd: ROOT, env: { ...process.env, ...extraEnv } },
        (error, stdout, stderr) => {
          const code = error === null ? 0 : typeof error.code === "number" ? error.code : 1;
          resolve({ code, stdout, stderr });
        },
      );
    });

  test("an unset key variable is credential_missing", async () => {
    const r = await find([
      "--embedder",
      EMBEDDER,
      "--embedder-key-env",
      "GIDX_TEST_UNSET_KEY",
      "--allow-retention",
    ]);
    assert.notEqual(r.code, 0);
    assert.match(r.stdout + r.stderr, /credential_missing/);
  });

  test("a set key variable finds without a request and never prints the key", async () => {
    const r = await find(
      [
        "--embedder",
        EMBEDDER,
        "--embedder-key-env",
        "GIDX_TEST_SET_KEY",
        "--allow-retention",
        "--no-embed-query",
      ],
      { GIDX_TEST_SET_KEY: SECRET },
    );
    assert.equal(r.code, 0, r.stderr);
    assert.doesNotMatch(r.stdout + r.stderr, /sk-cli-SECRET/);
    assert.doesNotMatch(r.stderr, /network request attempted/);
  });

  test("a direct-route embedder without --allow-retention fails naming the flag", async () => {
    const r = await find(["--embedder", EMBEDDER, "--embedder-key-env", "GIDX_TEST_SET_KEY"], {
      GIDX_TEST_SET_KEY: SECRET,
    });
    assert.notEqual(r.code, 0);
    assert.match(r.stdout + r.stderr, /invalid_input/);
    assert.match(r.stdout + r.stderr, /--allow-retention/);
  });

  test("a hosted embedder without --embedder-key-env is invalid_input", async () => {
    const r = await find(["--embedder", EMBEDDER]);
    assert.notEqual(r.code, 0);
    assert.match(r.stdout + r.stderr, /invalid_input/);
  });

  test("a route outside the hosted routes is invalid_input", async () => {
    const r = await find(["--embedder", "nowhere/openai/text-embedding-3-large"]);
    assert.notEqual(r.code, 0);
    assert.match(r.stdout + r.stderr, /invalid_input/);
    assert.match(r.stdout + r.stderr, /Unknown route/);
  });

  test("public search refuses a hosted embedder without --embed-query, before any request", async () => {
    const r = await gidx(
      [
        "find-public",
        "red",
        "--embedder",
        "cohere/cohere/embed-v5.0-pro",
        "--embedder-key-env",
        "GIDX_TEST_SET_KEY",
        "--allow-retention",
      ],
      { GIDX_TEST_SET_KEY: SECRET },
    );
    assert.notEqual(r.code, 0);
    assert.match(r.stdout + r.stderr, /invalid_input/);
    assert.match(r.stdout + r.stderr, /--embed-query/);
    assert.doesNotMatch(r.stdout + r.stderr, /network request attempted/);
  });
});
