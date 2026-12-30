import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { cp, readdir, readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { once } from "node:events";
import { join } from "node:path";
import { test } from "node:test";
import { Follower } from "../../src/folder-copy.ts";
import { FOLDER_FORMAT_VERSION, FOLLOWING } from "../../src/index-format.ts";
import { COPIED } from "../../src/ledger.ts";
import { LanceStore } from "../../src/lance-store.ts";
import { ScriptedEmbedder } from "../../src/scripted.ts";
import { createHash } from "node:crypto";
import { cleanupLast, tempDir } from "../helpers/fixture.ts";
import { until } from "../helpers/until.ts";

test("a follower whose takeover fails keeps the files that the copy names again", async (t) => {
  const [dir, objects, folder] = await Promise.all([1, 2, 3].map(() => tempDir("follower-again")));
  for (const made of [dir!, objects!, folder!]) cleanupLast(t, made);
  const store = await LanceStore.open(dir!, { embedders: [new ScriptedEmbedder()], fields: {} });
  t.after(() => store.close());
  /** Saves one vector, and answers the table's newest manifest and its files. */
  const saved = async (sha256: string) => {
    await store.cacheVectors("/c/e", [{ sha256, view: "", vec: new Float32Array([1, 0]) }]);
    await cp(join(dir!, "vectors.lance"), join(objects!, "vectors.lance"), { recursive: true });
    const versions = await readdir(join(dir!, "vectors.lance", "_versions"));
    // LanceDB counts its versions down in their names.
    return `vectors.lance/_versions/${versions.filter((name) => name.endsWith(".manifest")).sort()[0]}`;
  };
  const first = await saved("a");
  const second = await saved("b");
  assert.notEqual(first, second);

  // The least a follower asks a bucket for. It refuses each swap: the writer always came first.
  const layout = createHash("sha256").update(JSON.stringify(COPIED)).digest("hex").slice(0, 16);
  let [version, manifest] = [1, first];
  /** Whether the folder had its note when each data file was asked for. */
  const noted: boolean[] = [];
  const server = createServer(async (req, res) => {
    const key = decodeURIComponent(new URL(req.url!, "http://a").pathname).slice("/b/copy/".length);
    if (req.method !== "GET") {
      version++;
      req.resume();
      return void res.writeHead(412).end();
    }
    const current = {
      format: FOLDER_FORMAT_VERSION,
      mark: String(version),
      tables: { vectors: `${manifest}.x` },
      ledger: { base: "ledger/x", size: 0, hash: "", grown: 0, changes: 0, layout, chain: "" },
    };
    if (key.includes("/data/")) noted.push(existsSync(join(folder!, FOLLOWING)));
    const path = join(objects!, key.endsWith(".manifest.x") ? key.slice(0, -2) : key);
    const body = key === "current" ? JSON.stringify(current) : await readFile(path).catch(() => {});
    if (body === undefined) return void res.writeHead(404).end();
    res.writeHead(200, { etag: `"${version}"`, "content-length": Buffer.byteLength(body) });
    res.end(body);
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server[Symbol.asyncDispose]());
  const { port } = server.address() as { port: number };
  const copy = {
    uri: "s3://b/copy",
    options: { endpoint: `http://127.0.0.1:${port}` },
    credentialsEnv: { accessKeyId: "KEY", secretAccessKey: "SECRET" },
    env: { KEY: "test", SECRET: "test" },
  };
  const follower = await Follower.start(folder!, copy, () => {});
  t.after(() => follower.close());

  [version, manifest] = [2, second];
  await until(async () => follower.applied.etag === '"2"');
  assert.ok(existsSync(join(folder!, first)), "searches may still read it");
  // A snapshot from before is restored, and the takeover finds that first.
  [version, manifest] = [3, first];
  await assert.rejects(follower.takeOver(), { code: "store_locked" });
  assert.equal(follower.applied.etag, '"3"');
  await follower["leftovers"].drop(folder!, performance.now() + 1, 0);
  assert.ok(existsSync(join(folder!, first)), "the copy names it again");
  assert.equal(existsSync(join(folder!, second)), false);

  // It starts again on its folder, also when it was ended before its first file was whole.
  assert.ok(noted.length > 0 && noted.every(Boolean));
  await follower.close();
  [version, manifest] = [4, second];
  const again = await Follower.start(folder!, copy, () => {});
  t.after(() => again.close());
  assert.equal(again.applied.etag, '"4"');
  assert.ok(existsSync(join(folder!, second)));
});
