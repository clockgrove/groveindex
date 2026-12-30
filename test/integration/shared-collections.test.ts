import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import { join } from "node:path";
import { test } from "node:test";
import { openIndex } from "../../src/open-index.ts";
import { cleanup, tempDir } from "../helpers/fixture.ts";
import { observeStarts } from "../shared-client.ts";

test("two programs share fields, isolate collections and exit after the last close", async (t) => {
  const folder = await tempDir("shared-collections");
  const options = {
    backend: "shared",
    folder,
    state: join(folder, "state"),
    embedder: "scripted",
    cacheLimit: 67108864,
    fields: { topic: "string", at: "number" },
  } as const;
  const observer = observeStarts();
  let client: { close(): Promise<void> } | undefined;
  t.after(async () => {
    observer.stop();
    await client?.close();
    await Promise.all(observer.exits.values());
    await cleanup(folder);
  });
  const writer = await openIndex(options);
  client = writer;
  const pid = (await writer.status()).shared!.pid;
  const exit = observer.exits.get(pid);
  assert.ok(exit);
  await writer.put(
    ["a", "b", "c"].map((id, i) => ({
      id,
      markdown: "lantern",
      fields: { topic: i < 2 ? "red" : "blue", at: i + 1 },
    })),
  );
  const child = fork(
    new URL("../shared-collections-client.ts", import.meta.url),
    [JSON.stringify(options)],
    { execArgv: [] },
  );
  const done = once(child, "exit");
  try {
    const [other] = await Promise.race([once(child, "message"), done]);
    assert.equal(other, pid);
    assert.deepEqual((await writer.find({ words: "lantern" })).hits.map((h) => h.id).sort(), [
      "a",
      "b",
      "c",
    ]);
    await writer.close();
    client = undefined;
    child.send("closed");
    assert.deepEqual(await done, [0, null]);
    assert.deepEqual(await exit, [0, null]);
  } finally {
    if (child.connected) child.kill();
  }
});

test("shared cache limit requires positive whole bytes", async () => {
  for (const cacheLimit of [0, -1, 0.5, Number.NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    await assert.rejects(openIndex({ backend: "shared", folder: ".", cacheLimit }), {
      code: "invalid_input",
      message: /cache/i,
    });
  }
});
