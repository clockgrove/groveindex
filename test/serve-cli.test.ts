import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { join } from "node:path";
import { test } from "node:test";
import { main } from "../src/cli.ts";
import { listCollections } from "../src/collections.ts";
import { cleanup, tempDir } from "./helpers/fixture.ts";

test("serve --store writes to that folder, binds all interfaces with --host and limits bodies", async (t) => {
  const folder = await tempDir("serve-cli");
  const dir = join(folder, "store");
  const child = spawn(
    process.execPath,
    [
      "src/cli.ts",
      "serve",
      "--store",
      dir,
      "--folder",
      folder,
      "--collection",
      "photos",
      "--host",
      "--port",
      "0",
      "--body-limit",
      "100",
      "--embedder",
      "scripted",
      "--json",
    ],
    { env: { ...process.env, GROVEINDEX_API_KEY: "serve-test" } },
  );
  const closed = once(child, "close");
  t.after(async () => {
    child.kill();
    await closed;
    await cleanup(folder);
  });
  let errors = "";
  child.stderr.on("data", (chunk) => {
    errors += chunk;
  });
  const address = Promise.withResolvers<string>();
  let output = "";
  child.stdout.on("data", (chunk) => {
    output += chunk;
    if (output.includes("\n")) address.resolve(output);
  });
  child.once("exit", () => address.reject(new Error(errors)));
  const { url } = JSON.parse(await address.promise) as { url: string };
  assert.equal(new URL(url).hostname, "0.0.0.0");
  const post = (body: string) =>
    fetch(`${url.replace("0.0.0.0", "127.0.0.1")}/v1/indexes/photos/put`, {
      method: "POST",
      headers: { authorization: "Bearer serve-test" },
      body,
    });
  const tooBig = await post(" ".repeat(101));
  assert.equal(tooBig.status, 413);
  assert.equal(
    ((await tooBig.json()) as { error: { code: string } }).error.code,
    "payload_too_large",
  );
  const put = await post(JSON.stringify({ documents: { id: "lamp", markdown: "red lantern" } }));
  assert.equal(put.status, 200, await put.text());
  assert.deepEqual(
    (await listCollections({ dir })).map(({ name, documents }) => [name, documents]),
    [["photos", 1]],
  );
});

test("serve rejects an out-of-range body limit before opening the store", async (t) => {
  process.env.SERVE_CLI_TEST_KEY = "serve-test";
  t.after(() => {
    delete process.env.SERVE_CLI_TEST_KEY;
  });
  let error = "";
  const code = await main(
    ["serve", "--key-env", "SERVE_CLI_TEST_KEY", "--body-limit", "268435457", "--json"],
    {
      stdout: () => {},
      stderr: (s) => {
        error += s;
      },
    },
  );
  assert.equal(code, 1);
  assert.equal(JSON.parse(error).error.code, "invalid_input");
  assert.match(JSON.parse(error).error.message, /bodyLimit/);
});
