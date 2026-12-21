import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "../src/cli.ts";
import { startServer } from "../src/server.ts";
import { cleanup, tempDir } from "./helpers/fixture.ts";

async function run(...args: string[]) {
  let output = "";
  let error = "";
  const code = await main([...args, "--json"], {
    stdout: (s) => {
      output += s;
    },
    stderr: (s) => {
      error += s;
    },
  });
  assert.equal(code, 0, error);
  return JSON.parse(output);
}

test("generated CLI entries configure remote get and paged list", async (t) => {
  const key = await run("keys", "new", "--scope", "write", "--label", "indexer");
  const signing = await run("signing-keys", "new");
  assert.equal(key.entry.label, "indexer");
  assert.equal(signing.secret.startsWith("-----BEGIN PRIVATE KEY-----"), true);
  const dir = await tempDir("access-cli");
  const server = await startServer({
    store: { dir },
    embedder: "scripted",
    keys: [key.entry],
    signingKeys: [signing.entry],
  });
  process.env.GIDX_ACCESS_CLI_TEST = key.secret;
  t.after(async () => {
    delete process.env.GIDX_ACCESS_CLI_TEST;
    await server.close();
    await cleanup(dir);
  });
  const put = await fetch(server.url + "/v1/indexes/default/put", {
    method: "POST",
    headers: { authorization: `Bearer ${key.secret}` },
    body: JSON.stringify({ documents: ["a", "b"].map((id) => ({ id, markdown: "red lantern" })) }),
  });
  assert.equal(put.status, 200, await put.text());
  const flags = ["--remote", server.url, "--key-env", "GIDX_ACCESS_CLI_TEST"];
  const first = await run(...flags, "list", "--limit", "1");
  assert.equal(first.nextOffset, 1);
  const doc = await run(...flags, "get", "a");
  assert.equal(doc.id, "a");
  assert.deepEqual(first.documents, [doc]);
  assert.equal((await run(...flags, "list", "--offset", "1")).documents[0].id, "b");
  assert.equal(await run(...flags, "get", "unknown"), null);
});
