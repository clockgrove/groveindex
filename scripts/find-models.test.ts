/** Run after setup with node --test scripts/find-models.test.ts on Linux x64. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { test, type TestContext } from "node:test";
import { mistralOcrConverter } from "@clockgrove/groveconvert";
import { main } from "../src/cli.ts";
import { cudaHost } from "../src/cuda.ts";
import { currentDevice, readProviders, withDevice } from "../src/device.ts";
import { mcpSession } from "../src/mcp-session.ts";
import { CLAP_MANIFEST, MODEL_MANIFEST, TEXT_MANIFEST } from "../src/model-manifest.ts";
import { defaultModelsDir } from "../src/paths.ts";
import { startServer } from "../src/server.ts";
import { closeIndex, folderStatus, openSurfaceIndex } from "../src/surface.ts";
import { keys } from "../test/helpers/access.ts";
import { textPng } from "../test/helpers/documents.ts";
import { cleanupLast, COLLECTION, tempDir } from "../test/helpers/fixture.ts";
import { spokenWav } from "../test/helpers/wav.ts";

async function fixture(t: TestContext) {
  const state = await tempDir("find-models");
  cleanupLast(t, state);
  const models = join(state, "models");
  const folder = join(state, "folder");
  await mkdir(models);
  await mkdir(folder);
  for (const { id } of [MODEL_MANIFEST, TEXT_MANIFEST, CLAP_MANIFEST])
    await symlink(resolve(defaultModelsDir(), id), join(models, id), "dir");
  const env = { ...process.env };
  delete env.GROVEINDEX_DEVICE;
  const flags = ["--folder", folder, "--state", state, "--models", models, "--json"];
  function run(...args: string[]) {
    return JSON.parse(
      execFileSync(process.execPath, ["src/cli.ts", ...flags, "--device", "cpu", ...args], {
        env,
        encoding: "utf8",
      }),
    );
  }
  async function loaded() {
    return Object.fromEntries(Object.entries(await readProviders(models)).filter(([, v]) => v));
  }
  async function clear() {
    for (const key of Object.keys(await loaded())) await rm(join(models, `.provider-${key}`));
  }
  async function build() {
    run("index");
    await clear();
  }
  async function find(...args: string[]) {
    let device;
    let output = "";
    const code = await main([...flags, "find", "lantern", ...args], {
      stdout: (line) => {
        output += line;
        device = currentDevice();
      },
      stderr: (line) => {
        output += line;
      },
    });
    assert.equal(code, 0, output);
    assert.ok(JSON.parse(output).hits.length);
    return device;
  }
  return { folder, models, state, build, run, find, clear, loaded };
}

async function documents(t: TestContext) {
  const f = await fixture(t);
  for (const [name, file] of Object.entries(COLLECTION))
    await writeFile(join(f.folder, name.replaceAll("/", "-") + ".md"), file.caption);
  await f.build();
  return f;
}

test("default words avoid even a CUDA driver probe", async (t) => {
  const f = await documents(t);
  const driver = t.mock.method(cudaHost, "driver");
  assert.equal(await f.find(), "cpu");
  assert.equal(driver.mock.callCount(), 0);
  assert.deepEqual(await f.loaded(), { text: "cpu" });
});

test("explicit device selects cpu or probes for CUDA", async (t) => {
  const f = await documents(t);
  const driver = t.mock.method(cudaHost, "driver");
  assert.equal(await f.find("--device", "cpu"), "cpu");
  assert.equal(driver.mock.callCount(), 0);
  assert.deepEqual(await f.loaded(), { text: "cpu" });
  await f.clear();
  assert.equal(await f.find("--device", "auto"), "auto");
  assert.ok(driver.mock.callCount() > 0);
  const loaded = await f.loaded();
  assert.deepEqual(Object.keys(loaded), ["text"]);
  assert.ok(loaded.text === "cpu" || loaded.text === "cuda");
});

test("indexed vectors determine exactly which models run", async (t) => {
  const empty = await fixture(t);
  await empty.build();
  assert.deepEqual(empty.run("find", "nothing").hits, []);
  assert.deepEqual(await empty.loaded(), {});
  const f = await documents(t);
  f.run("find", "lantern");
  assert.deepEqual(await f.loaded(), { text: "cpu" });
  await f.clear();
  const image = await textPng("Zirconium");
  const example = join(f.state, "example.png");
  await writeFile(example, image);
  assert.deepEqual(f.run("find", "--like", example).hits, []);
  assert.deepEqual(await f.loaded(), {});
  for (const [name, bytes, model] of [
    ["picture.png", image, "siglip2"],
    ["sound.wav", spokenWav("sound", { leadS: 1 }), "clap"],
  ] as const) {
    const media = await fixture(t);
    await writeFile(join(media.folder, name), bytes);
    await media.build();
    assert.equal(media.run("find", "testing").hits[0].id, name);
    assert.deepEqual(await media.loaded(), { text: "cpu", [model]: "cpu" });
  }
});

test("fixture order and scores match the full encoder", async (t) => {
  const f = await documents(t);
  const index = await withDevice("cpu", () => openSurfaceIndex(f, { readOnly: true }));
  t.after(() => closeIndex(index));
  for (const words of ["red lantern", "blue  crystal", "灯笼", "wooden porch?"]) {
    const expected = (await index.find({ words })).hits;
    const actual = f.run("find", words).hits;
    assert.ok(expected.length);
    assert.deepEqual(
      actual.map((h: { id: string }) => h.id),
      expected.map((h) => h.id),
    );
    expected.forEach((hit, i) => {
      assert.ok(Math.abs(actual[i].score - hit.score) <= 1e-4);
      assert.deepEqual(actual[i].signals, hit.signals);
    });
  }
});

test("status fields match folder status without loading any model", async (t) => {
  const f = await documents(t);
  const expected = await withDevice("cpu", async () => {
    const index = await openSurfaceIndex(f, { readOnly: true });
    try {
      return await folderStatus(index, f.folder, {
        ...f,
        converters: [
          mistralOcrConverter({ retention: "provider-terms", keyEnv: "MISTRAL_API_KEY" }),
        ],
      });
    } finally {
      await closeIndex(index);
    }
  });
  await f.clear();
  const actual = f.run("status");
  assert.deepEqual(await f.loaded(), {});
  assert.deepEqual(
    actual,
    JSON.parse(JSON.stringify({ ...expected, providers: await readProviders(f.models) })),
  );
  f.run("status", "--reranker", "bundled");
  assert.deepEqual(await f.loaded(), {});
});

test("server models stay warm across calls on the selected device", async (t) => {
  const f = await documents(t);
  await withDevice("cpu", async () => {
    const session = await mcpSession(f);
    try {
      const index = await session.index();
      assert.deepEqual(await f.loaded(), { text: "cpu" });
      assert.equal(await session.index(), index);
      await index.find({ words: "blue" });
      await f.clear();
      await index.find({ words: "red" });
      assert.deepEqual(await f.loaded(), {});
    } finally {
      await session.close();
    }
    const server = await startServer({
      store: { dir: join(f.state, "store") },
      models: f.models,
      keys,
      listen: false,
    });
    try {
      await server.warm();
      assert.deepEqual(await f.loaded(), { text: "cpu", siglip2: "cpu", clap: "cpu" });
      await f.clear();
      await server.warm();
      assert.deepEqual(await f.loaded(), {});
    } finally {
      await server.close();
    }
  });
});
