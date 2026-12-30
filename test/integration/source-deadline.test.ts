import assert from "node:assert/strict";
import { once } from "node:events";
import { writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { it } from "node:test";
import { pendingSource } from "../../src/sync-source.ts";
import { feedSource } from "../../src/feed.ts";
import { folderSource } from "../../src/folder.ts";
import { LocalIndex } from "../../src/local.ts";
import { MemoryStore } from "../../src/memory-store.ts";
import { ScriptedEmbedder } from "../../src/scripted.ts";
import { cleanup, tempDir } from "../helpers/fixture.ts";

const expired = { code: "deadline_exceeded" };
const open = () =>
  LocalIndex.open({
    dir: ".",
    fields: {},
    store: new MemoryStore(),
    embedder: new ScriptedEmbedder(),
  });

it("aborting pendingSource disconnects a feed and stops listing before the next request", async (t) => {
  const index = await open();
  const cacheDir = await tempDir("feeds");
  const controller = new AbortController();
  const paths: string[] = [];
  const closed = Promise.withResolvers<boolean>();
  const server = createServer((req, res) => {
    paths.push(req.url ?? "");
    res.on("close", () => closed.resolve(!res.writableFinished));
    res.setTimeout(3000, () => res.end("<rss version='2.0'><channel/></rss>"));
    controller.abort();
  });
  t.after(async () => {
    server.closeAllConnections();
    server.close();
    await index.close();
    await cleanup(cacheDir);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const source = feedSource({ feeds: [base + "/first", base + "/second"], cacheDir });
  await assert.rejects(pendingSource(index, source, { signal: controller.signal }), expired);
  assert.equal(await closed.promise, true);
  assert.deepEqual(paths, ["/first"]);
});

it("aborting pendingSource at a bad sidecar stops folder traversal", async (t) => {
  const index = await open();
  const dir = await tempDir("sidecars");
  t.after(async () => {
    await index.close();
    await cleanup(dir);
  });
  for (const name of ["a.png", "b.png"]) {
    await writeFile(join(dir, name), "");
    await writeFile(join(dir, `.${name}.public.json`), "{");
  }
  const controller = new AbortController();
  const omitted: string[] = [];
  const source = folderSource(dir, {
    onLeftOut(entry) {
      omitted.push(entry.reason);
      controller.abort();
    },
  });
  const list = source.list;
  let listing: ReturnType<typeof list> | undefined;
  source.list = (...args) => {
    listing = list(...args);
    return listing;
  };
  await assert.rejects(pendingSource(index, source, { signal: controller.signal }), expired);
  assert.ok(listing);
  await assert.rejects(listing, expired);
  assert.deepEqual(omitted, ["invalid_json"]);
});
