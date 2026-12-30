import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { after, before, describe, test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { cleanup, tempDir } from "../helpers/fixture.ts";

const ROOT = join(import.meta.dirname, "../..");
const EMBEDDER = "openai/openai/text-embedding-3-large";
const DIMENSION = 3072;

interface Run {
  code: number;
  stdout: string;
  stderr: string;
}

const PRELOAD = `
globalThis.fetch = async (_url, init) => {
  const { input } = JSON.parse(init.body);
  const texts = Array.isArray(input) ? input : [input];
  const data = texts.map((t, index) => ({
    object: "embedding",
    index,
    embedding: Array.from({ length: ${DIMENSION} }, (_, i) => ((t.charCodeAt(i % t.length) + i) % 17) + 1),
  }));
  return new Response(
    JSON.stringify({ object: "list", data, model: "text-embedding-3-large", usage: { prompt_tokens: 1, total_tokens: 1 } }),
    { status: 200, headers: { "content-type": "application/json" } },
  );
};
`;

describe("gidx --allow-retention", () => {
  let dir: string;
  let preload: string;
  let folder: string;

  before(async () => {
    dir = await tempDir("retention-cli");
    preload = join(dir, "fetch.mjs");
    await writeFile(preload, PRELOAD);
    folder = join(dir, "folder");
    await mkdir(folder);
    await writeFile(join(folder, "lantern.txt"), "red lantern glowing on a wooden porch");
  });
  after(() => cleanup(dir));

  const gidx = (args: string[], at = folder): Promise<Run> =>
    new Promise((resolve) => {
      execFile(
        process.execPath,
        ["--import", pathToFileURL(preload).href, "src/cli.ts", ...args, "--folder", at],
        { cwd: ROOT, env: { ...process.env, GIDX_TEST_KEY: "sk-retention-SECRET" } },
        (error, stdout, stderr) => {
          const code = error === null ? 0 : typeof error.code === "number" ? error.code : 1;
          resolve({ code, stdout, stderr });
        },
      );
    });
  const hostedArgs = ["--embedder", EMBEDDER, "--embedder-key-env", "GIDX_TEST_KEY"];

  test("a direct-route embedder without the flag fails naming it", async () => {
    const r = await gidx(["index", ...hostedArgs]);
    assert.notEqual(r.code, 0);
    assert.match(r.stderr, /invalid_input/);
    assert.match(r.stderr, /--allow-retention/);
  });

  test("with the flag it indexes, and status shows the retention record", async () => {
    const indexed = await gidx(["index", ...hostedArgs, "--allow-retention"]);
    assert.equal(indexed.code, 0, indexed.stderr);

    const text = await gidx(["status", ...hostedArgs, "--allow-retention"]);
    assert.equal(text.code, 0, text.stderr);
    assert.match(text.stdout, /^retention embedder openai\/.*: provider-terms$/m);

    const json = await gidx(["status", ...hostedArgs, "--allow-retention", "--json"]);
    const status = JSON.parse(json.stdout);
    assert.equal(status.retention[0].kind, "embedder");
    assert.equal(status.retention[0].retention, "provider-terms");
  });

  test("the flag is accepted after the subcommand", async () => {
    const r = await gidx(["status", "--allow-retention", ...hostedArgs]);
    assert.equal(r.code, 0, r.stderr);
  });

  test("a hosted converter without the flag fails naming it, before any request", async () => {
    const docs = join(dir, "docs");
    await mkdir(docs);
    await writeFile(join(docs, "scan.pdf"), "%PDF-1.4\n");
    const r = await gidx(
      ["index", "--embedder", "scripted", "--convert-with", "mistral-ocr"],
      docs,
    );
    assert.notEqual(r.code, 0);
    assert.match(r.stderr, /invalid_input/);
    assert.match(r.stderr, /--allow-retention/);
  });
});

describe("the MCP server's retention settings", () => {
  async function withEmbedder(preload: string, check: (client: Client) => Promise<void>) {
    const root = await tempDir("retention-mcp");
    const fetchStub = join(root, "fetch.mjs");
    await writeFile(fetchStub, preload);
    const docs = join(root, "docs");
    await mkdir(docs);
    await writeFile(join(docs, "lantern.txt"), "red lantern glowing on a wooden porch");
    const client = new Client({ name: "test", version: "0" });
    try {
      await client.connect(
        new StdioClientTransport({
          command: process.execPath,
          args: [
            "src/cli.ts",
            "mcp",
            "--allow-retention",
            ...["--embedder", EMBEDDER, "--embedder-key-env", "GIDX_TEST_KEY"],
            ...["--folder", docs],
          ],
          cwd: ROOT,
          env: {
            ...(process.env as Record<string, string>),
            GIDX_TEST_KEY: "sk-mcp-SECRET",
            NODE_OPTIONS: [process.env.NODE_OPTIONS, "--import=" + pathToFileURL(fetchStub).href]
              .filter(Boolean)
              .join(" "),
          },
          stderr: "ignore",
        }),
      );
      await check(client);
    } finally {
      await client.close();
      await cleanup(root);
    }
  }

  test("status lists the embedder's retention; the flag follows the subcommand", async () => {
    await withEmbedder(PRELOAD, async (client) => {
      const indexed = await client.callTool({ name: "index", arguments: {} });
      assert.notEqual(indexed.isError, true, JSON.stringify(indexed.content));
      const r = await client.callTool({ name: "status", arguments: {} });
      const status = JSON.parse((r.content as { text: string }[])[0]?.text ?? "");
      assert.equal(status.retention[0].kind, "embedder");
      assert.equal(status.retention[0].retention, "provider-terms");
    });
  });

  test("index reports credential_missing when the embedder rejects the key", async () => {
    await withEmbedder(
      'globalThis.fetch = async () => new Response("Rejected", { status: 401 });',
      async (client) => {
        const indexed = await client.callTool({ name: "index", arguments: {} });
        assert.equal(indexed.isError, true);
        assert.equal(
          JSON.parse((indexed.content as { text: string }[])[0]!.text).error.code,
          "credential_missing",
        );
      },
    );
  });
});
