import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { before, describe, test } from "node:test";
import { CANARY_TEXT } from "../../src/canary.ts";
import { tempDir } from "../helpers/fixture.ts";

const ROOT = join(import.meta.dirname, "../..");
const SPACE = "openai/openai/text-embedding-3-large";
const SECRET = "sk-space-SECRET";
const DIMENSION = 3072;

interface Run {
  code: number;
  stdout: string;
  stderr: string;
}

const PRELOAD = `
import { appendFileSync } from "node:fs";
globalThis.fetch = async (_url, init) => {
  const { input } = JSON.parse(init.body);
  const texts = Array.isArray(input) ? input : [input];
  for (const t of texts) appendFileSync(process.env.GIDX_TEST_FETCH_LOG, JSON.stringify(t) + "\\n");
  const data = texts.map((t, index) => ({
    object: "embedding",
    index,
    embedding: Array.from({ length: ${DIMENSION} }, (_, i) => ((t.charCodeAt(i % t.length) + i) % 17) + 1),
  }));
  return new Response(
    JSON.stringify({
      object: "list",
      data,
      model: "text-embedding-3-large",
      usage: { prompt_tokens: 1, total_tokens: 1 },
    }),
    { status: 200, headers: { "content-type": "application/json" } },
  );
};
`;

describe("gidx --space, a hosted text space beside the image-text one", () => {
  let preload: string;
  let folder: string;
  let log: string;

  before(async () => {
    const dir = await tempDir("cli-text-space");
    preload = join(dir, "fetch.mjs");
    await writeFile(preload, PRELOAD);
    folder = join(dir, "folder");
    await mkdir(folder);
    log = join(dir, "fetch.log");
    await writeFile(log, "");
  });

  const sent = async (): Promise<string[]> =>
    (await readFile(log, "utf8"))
      .split("\n")
      .filter((l) => l !== "")
      .map((l) => JSON.parse(l) as string);
  const reset = (): Promise<void> => writeFile(log, "");

  const gidx = (args: string[], withKey = true): Promise<Run> =>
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
        {
          cwd: ROOT,
          env: {
            ...process.env,
            GIDX_TEST_FETCH_LOG: log,
            ...(withKey && { GIDX_TEST_SPACE_KEY: SECRET }),
          },
        },
        (error, stdout, stderr) => {
          const code = error === null ? 0 : typeof error.code === "number" ? error.code : 1;
          resolve({ code, stdout, stderr });
        },
      );
    });
  const withSpace = (args: string[]): string[] => [
    ...args,
    "--embedder",
    "scripted",
    "--allow-retention",
    "--space",
    SPACE,
    "--space-key-env",
    "GIDX_TEST_SPACE_KEY",
  ];
  const quiet = (r: Run): void => {
    assert.doesNotMatch(r.stdout + r.stderr, /sk-space-SECRET/);
  };

  test("put embeds the document text and stores the canary", async () => {
    await reset();
    const doc = JSON.stringify({ id: "note", markdown: "Heron wings over the reeds" });
    const r = await put(doc);
    assert.equal(r.code, 0, r.stderr);
    quiet(r);
    const texts = await sent();
    assert.equal(texts.filter((t) => t === CANARY_TEXT).length, 1);
    assert.equal(texts.filter((t) => t.includes("Heron wings")).length, 1);
  });

  function put(body: string): Promise<Run> {
    const file = join(folder, "..", "doc.json");
    return writeFile(file, body).then(() => gidx(withSpace(["put", file])));
  }

  test("status sends nothing and reports no drift", async () => {
    await reset();
    const r = await gidx(withSpace(["status"]));
    assert.equal(r.code, 0, r.stderr);
    quiet(r);
    assert.deepEqual(await sent(), []);
    assert.equal("drift" in JSON.parse(r.stdout), false);
  });

  test("status --check-drift sends the canary once and reports the cosine", async () => {
    await reset();
    const r = await gidx(withSpace(["status", "--check-drift"]));
    assert.equal(r.code, 0, r.stderr);
    quiet(r);
    assert.deepEqual(await sent(), [CANARY_TEXT]);
    const { drift } = JSON.parse(r.stdout);
    assert.equal(drift.length, 1);
    assert.equal(drift[0].space, SPACE);
    assert.ok(Math.abs(drift[0].cosine - 1) < 1e-6, String(drift[0].cosine));
  });

  test("find sends the words by default; --no-embed-query sends nothing", async () => {
    await reset();
    const r = await gidx(withSpace(["find", "heron"]));
    assert.equal(r.code, 0, r.stderr);
    quiet(r);
    assert.deepEqual(await sent(), ["heron"]);
    await reset();
    const off = await gidx(withSpace(["find", "heron", "--no-embed-query"]));
    assert.equal(off.code, 0, off.stderr);
    assert.deepEqual(await sent(), []);
  });

  test("find --embed-query sends the words once and ranks in the text space", async () => {
    await reset();
    const r = await gidx(withSpace(["find", "heron", "--embed-query"]));
    assert.equal(r.code, 0, r.stderr);
    quiet(r);
    assert.deepEqual(await sent(), ["heron"]);
    assert.match(r.stdout, /"signal":"words-text"/);
    assert.ok(r.stdout.includes(`"space":"${SPACE}"`));
  });

  test("--space without --space-key-env is invalid_input", async () => {
    const r = await gidx(["find", "heron", "--embedder", "scripted", "--space", SPACE]);
    assert.notEqual(r.code, 0);
    assert.match(r.stdout + r.stderr, /invalid_input/);
  });

  test("a multimodal model named by --space embeds text only; images stay in the image-text space", async () => {
    const dir = await tempDir("cli-text-space-multimodal");
    const media = join(dir, "folder");
    await mkdir(media);
    await writeFile(join(media, "lantern.png"), "red lantern glowing on a wooden porch");
    const bodies = join(dir, "bodies.log");
    await writeFile(bodies, "");
    const voyage = join(dir, "voyage.mjs");
    await writeFile(
      voyage,
      `
import { appendFileSync } from "node:fs";
globalThis.fetch = async (_url, init) => {
  appendFileSync(process.env.GIDX_TEST_BODIES, init.body + "\\n");
  const b = JSON.parse(init.body);
  const items = b.input ?? b.inputs;
  const data = items.map((_, index) => ({
    object: "embedding",
    index,
    embedding: Array.from({ length: 1024 }, (_, i) => ((index + i) % 7) + 1),
  }));
  return new Response(JSON.stringify({ object: "list", data, model: b.model, usage: { total_tokens: 1 } }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
};
`,
    );
    const r = await new Promise<Run>((resolve) => {
      execFile(
        process.execPath,
        [
          "--import",
          pathToFileURL(voyage).href,
          "src/cli.ts",
          "index",
          "--folder",
          media,
          "--embedder",
          "scripted",
          "--allow-retention",
          "--space",
          "voyage/voyage/voyage-multimodal-3.5",
          "--space-key-env",
          "GIDX_TEST_SPACE_KEY",
          "--json",
        ],
        {
          cwd: ROOT,
          env: { ...process.env, GIDX_TEST_BODIES: bodies, GIDX_TEST_SPACE_KEY: SECRET },
        },
        (error, stdout, stderr) => {
          const code = error === null ? 0 : typeof error.code === "number" ? error.code : 1;
          resolve({ code, stdout, stderr });
        },
      );
    });
    assert.equal(r.code, 0, r.stderr);
    quiet(r);
    const sentBodies = (await readFile(bodies, "utf8")).split("\n").filter((l) => l !== "");
    assert.ok(sentBodies.length > 0);
    const all = sentBodies.join("\n");
    assert.doesNotMatch(all, /image_base64|"type":"image/);
    // The space still embeds the image's text view (its path) and the canary.
    assert.match(all, /lantern\.png/);
    assert.ok(all.includes(CANARY_TEXT));
  });
});
