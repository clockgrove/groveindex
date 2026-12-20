import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { cleanup, tempDir } from "./helpers/fixture.ts";
import { fixture, type PublicServer, startPublicServer } from "./helpers/public-server.ts";

const ROOT = join(import.meta.dirname, "..");

const THUMBS: Record<string, string> = {
  "/v1/images/3f2a9c1e-5b7d-4e8a-9a61-0c2d7e4f1a10/thumb/": "red lantern",
  "/v1/images/7d6b0e42-18c3-4f95-b2a7-6e9d3a5c8b21/thumb/": "stone bridge in fog",
  "/v1/images/a91c5d07-42e6-4b38-8f10-d3b7e2a64c32/thumb/": "paper festival crowd",
  "/v1/images/c5e8f2a3-9d14-47b0-a6c9-1f3e7b8d2d43/thumb/": "old bridge arch",
  "/thumb/lantern.jpg": "lantern glowing at night",
  "/thumb/harbour.jpg": "quiet harbour boats",
  "/thumb/doorway.jpg": "mystery doorway",
  "/thumb/flats.jpg": "salt flats horizon",
};

const { OPENVERSE_CLIENT_ID: _a, OPENVERSE_CLIENT_SECRET: _b, ...baseEnv } = process.env;

let server: PublicServer;
let childEnv: Record<string, string | undefined>;

before(async () => {
  server = await startPublicServer([
    { path: "/v1/images/", body: fixture("openverse/search.json") },
    { path: "/w/api.php", body: fixture("commons/search.json") },
    ...Object.entries(THUMBS).map(([path, body]) => ({
      path,
      contentType: "image/jpeg",
      body,
    })),
  ]);
  childEnv = {
    ...baseEnv,
    GIDX_OPENVERSE_URL: server.base,
    GIDX_COMMONS_URL: `${server.base}/w/api.php`,
  };
});
after(() => server.close());

interface Run {
  code: number;
  stdout: string;
  stderr: string;
}

const gidx = (args: string[], env = childEnv): Promise<Run> =>
  new Promise((resolve) => {
    execFile(
      process.execPath,
      ["src/cli.ts", ...args],
      { cwd: ROOT, env: env as NodeJS.ProcessEnv },
      (error, stdout, stderr) => {
        const code = error === null ? 0 : typeof error.code === "number" ? error.code : 1;
        resolve({ code, stdout, stderr });
      },
    );
  });

interface Hit {
  id: string;
  title: string;
  provider: string;
  licence: string;
  landing: string;
  attribution: string;
  signals: { signal: string }[];
  thumbnail?: string;
}
interface Out {
  hits: Hit[];
  calls: { provider: string; purpose: string; status: number | null }[];
}

const publicJson = async (folder: string, ...args: string[]): Promise<Out> => {
  const r = await gidx(["public", ...args, "--embedder", "scripted", "--json", "--folder", folder]);
  assert.equal(r.code, 0, r.stderr);
  return JSON.parse(r.stdout) as Out;
};

describe("gidx public", () => {
  test("ranks hits from both providers and stores nothing", async () => {
    const dir = await tempDir("public-cli");
    try {
      const out = await publicJson(dir, "red", "lantern");
      assert.deepEqual([...new Set(out.hits.map((h) => h.provider))].sort(), [
        "commons",
        "openverse",
      ]);
      for (const h of out.hits) {
        assert.ok(h.landing && h.licence && h.attribution, JSON.stringify(h));
      }
      assert.match(out.hits[0]?.title ?? "", /lantern/i);
      for (const p of ["openverse", "commons"]) {
        assert.ok(
          out.calls.some((c) => c.provider === p && c.purpose === "search" && c.status === 200),
          p,
        );
      }
      assert.equal(existsSync(join(dir, ".gidx")), false);
    } finally {
      await cleanup(dir);
    }
  });

  test("prints readable output and validates its options", async () => {
    const dir = await tempDir("public-cli");
    try {
      const r = await gidx(["public", "red", "lantern", "--embedder", "scripted", "--folder", dir]);
      assert.equal(r.code, 0, r.stderr);
      assert.match(r.stdout, /^1\. \[/);
      assert.match(r.stdout, /\n {3}\S/);

      const cc0 = await publicJson(dir, "red", "lantern", "--licence", "cc0");
      assert.ok(cc0.hits.length > 0);
      assert.ok(cc0.hits.every((h) => h.licence === "cc0"));

      const bad = await gidx([
        "public",
        "x",
        "--licence",
        "nope",
        "--embedder",
        "scripted",
        "--json",
      ]);
      assert.equal(bad.code, 1);
      assert.match(bad.stderr, /invalid_input/);

      const remote = await gidx(["--remote", "http://x", "public", "x", "--embedder", "scripted"]);
      assert.equal(remote.code, 1);
      assert.match(remote.stderr, /invalid_input/);
    } finally {
      await cleanup(dir);
    }
  });

  test("prints the error of a provider whose 2xx reply failed", async () => {
    const dir = await tempDir("public-cli");
    const lagged = await startPublicServer([
      { path: "/w/api.php", body: fixture("commons/error-maxlag.json") },
    ]);
    try {
      const env = { ...childEnv, GIDX_COMMONS_URL: `${lagged.base}/w/api.php` };
      const args = ["public", "red", "lantern", "--embedder", "scripted", "--folder", dir];
      const r = await gidx(args, env);
      assert.equal(r.code, 0, r.stderr);
      assert.match(r.stdout, /^note: commons search 200 search failed: .*7 seconds lagged\.$/m);
    } finally {
      await lagged.close();
      await cleanup(dir);
    }
  });

  test("--like re-ranks the same hits", async () => {
    const dir = await tempDir("public-cli");
    try {
      await writeFile(join(dir, "like.txt"), "mystery doorway");
      const plain = await publicJson(dir, "red", "lantern");
      const liked = await publicJson(dir, "red", "lantern", "--like", join(dir, "like.txt"));
      const ids = (o: Out) => o.hits.map((h) => h.id);
      assert.deepEqual([...ids(liked)].sort(), [...ids(plain)].sort());
      assert.ok(
        liked.hits
          .filter((h) => h.thumbnail !== undefined)
          .every((h) => h.signals.some((s) => s.signal === "example")),
      );
      assert.notDeepEqual(ids(liked), ids(plain));
    } finally {
      await cleanup(dir);
    }
  });
});

describe("find_public", () => {
  async function withClient(args: string[], run: (c: Client) => Promise<void>) {
    const dir = await tempDir("public-mcp");
    const client = new Client({ name: "test", version: "0" });
    try {
      await client.connect(
        new StdioClientTransport({
          command: process.execPath,
          args: ["src/cli.ts", "mcp", "--embedder", "scripted", ...args, "--folder", dir],
          cwd: ROOT,
          env: childEnv as Record<string, string>,
        }),
      );
      await run(client);
    } finally {
      await client.close();
      await cleanup(dir);
    }
  }

  test("is offered only with --public and returns shared text", async () => {
    await withClient(["--public"], async (client) => {
      const names = (await client.listTools()).tools.map((t) => t.name);
      assert.ok(names.includes("find_public"));
      const r = await client.callTool({ name: "find_public", arguments: { words: "red lantern" } });
      assert.notEqual(r.isError, true);
      const data = r.structuredContent as {
        notice: string;
        hits: { shared: { attribution: string } }[];
      };
      assert.ok(data.notice.length > 0);
      assert.ok(data.hits.length > 0);
      for (const h of data.hits) assert.ok(h.shared.attribution);
    });
    await withClient([], async (client) => {
      const names = (await client.listTools()).tools.map((t) => t.name);
      assert.equal(names.includes("find_public"), false);
    });
  });
});
