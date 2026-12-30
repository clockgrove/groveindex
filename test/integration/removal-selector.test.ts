import assert from "node:assert/strict";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { RemoveSelector } from "../../src/contract/removal.ts";
import { FOLDER_FIELDS } from "../../src/folder.ts";
import { LocalIndex } from "../../src/local.ts";
import { mcpHttpHandler } from "../../src/mcp.ts";
import { openIndex } from "../../src/open-index.ts";
import { ScriptedEmbedder } from "../../src/scripted.ts";
import { startServer } from "../../src/server.ts";
import { bearer, keys } from "../helpers/access.ts";
import { cleanup, tempDir } from "../helpers/fixture.ts";
import { gidx } from "../helpers/gidx.ts";

test("remove refuses all alongside a filter or ids and keeps every document", async (t) => {
  const dir = await tempDir("removal-selector");
  const close: (() => unknown)[] = [() => cleanup(dir)];
  t.after(async () => {
    for (const release of close.reverse()) await release();
  });
  const local = await LocalIndex.open({
    dir,
    embedder: new ScriptedEmbedder(),
    fields: FOLDER_FIELDS,
  });
  close.push(() => local.close());
  await local.put([
    { id: "a", markdown: "one", fields: { folder: "birds" } },
    { id: "b", markdown: "two", fields: { folder: "trees" } },
  ]);
  const server = await startServer({
    indexes: [local],
    keys,
    host: "127.0.0.1",
    mcp: mcpHttpHandler(() => ({ folder: dir, index: async () => local })),
  });
  close.push(() => server.close());
  const headers = { authorization: "Bearer " + bearer };
  const client = new Client({ name: "test", version: "1.0.0" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL("/mcp", server.url), { requestInit: { headers } }),
  );
  close.push(() => client.close());
  const remote = await openIndex({ backend: "server", url: server.url, key: bearer });
  const intact = async () => {
    assert.deepEqual((await local.list()).documents.map((doc) => doc.id).sort(), ["a", "b"]);
  };
  const key = "GROVEINDEX_REMOVAL_TEST_KEY";
  process.env[key] = bearer;
  t.after(() => {
    delete process.env[key];
  });
  const remove = (...args: string[]) =>
    gidx(["remove", "--all", ...args, "--server", server.url, "--server-key-env", key, "--json"]);
  const filter = [{ field: "folder", op: "=", value: "birds" }];
  for (const choice of [{ filter }, { ids: ["a"] }]) {
    const mixed = { all: true, ...choice };
    const response = await fetch(server.url + "/v1/collections/default/remove", {
      method: "POST",
      headers,
      body: JSON.stringify(mixed),
    });
    assert.equal(response.status, 400);
    assert.partialDeepStrictEqual(await response.json(), { error: { code: "invalid_input" } });
    await intact();

    const result = await client.callTool({ name: "remove", arguments: mixed });
    assert.equal(result.isError, true);
    const [content] = result.content as { text: string }[];
    assert.equal(JSON.parse(content!.text).error.code, "invalid_input");
    await intact();

    const args = choice.filter ? ["--where", "folder=birds"] : ["a"];
    const cli = await remove(...args);
    assert.notEqual(cli.code, 0);
    assert.equal(JSON.parse(cli.stderr).error.code, "invalid_input");
    await intact();
  }
  for (const index of [local, remote]) {
    for (const choice of [{ filter }, { ids: ["a"] }, { filter: undefined }, { ids: undefined }]) {
      const mixed = { all: true, ...choice } as unknown as RemoveSelector;
      await assert.rejects(index.remove(mixed), { code: "invalid_input" });
      await intact();
    }
  }
  const all = await remove();
  assert.equal(all.code, 0, all.stderr);
  assert.equal(JSON.parse(all.stdout).removed, 2);
});
