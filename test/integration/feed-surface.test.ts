import assert from "node:assert/strict";
import { readdir, writeFile } from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { main } from "../../src/cli.ts";
import { FEED_FIELDS } from "../../src/feed.ts";
import { FOLDER_FIELDS } from "../../src/folder.ts";
import { LocalIndex } from "../../src/local.ts";
import { createMcpServer, mcpHttpHandler } from "../../src/mcp.ts";
import {
  ScriptedAudioEmbedder,
  ScriptedEmbedder,
  ScriptedTranscriber,
} from "../../src/scripted.ts";
import { defaultModelsDir, defaultStateDir } from "../../src/surface.ts";
import { cleanup, tempDir } from "../helpers/fixture.ts";
import { spokenWav } from "../helpers/wav.ts";

const OTTER = spokenWav("the otter crossed the river");
const HERON = spokenWav("the heron waits patiently");

// biome-ignore lint/suspicious/noExplicitAny: tool results are asserted on field by field
type Data = Record<string, any>;

async function call(client: Client, name: string, args: Record<string, unknown>) {
  const r = await client.callTool({ name, arguments: args });
  const text = (r.content as { text: string }[])[0]?.text ?? "";
  return { isError: r.isError === true, data: JSON.parse(text) as Data };
}

describe("indexing podcast feeds from the command line and the MCP server", () => {
  const dirs: string[] = [];
  const requests: string[] = [];
  let server: http.Server;
  let base: string;

  const rss = (title: string, guid: string, file: string, bytes: Uint8Array) =>
    `<?xml version="1.0"?><rss version="2.0"><channel><title>${title}</title><link>${base}</link><description>d</description><item><title>${title} episode</title><guid>${guid}</guid><enclosure url="${base}/${file}" length="${bytes.length}" type="audio/wav"/></item></channel></rss>`;

  before(async () => {
    server = http.createServer((req, res) => {
      requests.push(req.url ?? "");
      const send = (type: string, body: string | Uint8Array) => {
        res.writeHead(200, { "content-type": type });
        res.end(body);
      };
      if (req.url === "/a.xml")
        return send("application/rss+xml", rss("River", "ga", "a.wav", OTTER));
      if (req.url === "/b.xml")
        return send("application/rss+xml", rss("Marsh", "gb", "b.wav", HERON));
      if (req.url === "/a.wav") return send("audio/wav", OTTER);
      if (req.url === "/b.wav") return send("audio/wav", HERON);
      res.writeHead(404).end("no");
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  after(async () => {
    server.close();
    await cleanup(...dirs);
  });

  const folder = async (name: string) => {
    const dir = await tempDir(name);
    dirs.push(dir);
    await writeFile(
      join(dir, "feeds.opml"),
      `<?xml version="1.0"?><opml version="2.0"><head/><body><outline type="rss" text="A" xmlUrl="${base}/a.xml"/><outline type="rss" text="B" xmlUrl="${base}/b.xml"/></body></opml>`,
    );
    return dir;
  };

  const gidx = async (args: string[]) => {
    let stdout = "";
    let stderr = "";
    const code = await main(args, {
      stdout: (t) => {
        stdout += t;
      },
      stderr: (t) => {
        stderr += t;
      },
    });
    assert.equal(code, 0, stderr);
    return JSON.parse(stdout) as Data;
  };

  const cacheFiles = async (state: string) =>
    (await readdir(join(state, "feeds", "sha256"), { recursive: true })).length;

  describe("gidx index", () => {
    it("indexes the episode of a feed URL into the state directory, and find finds it", async () => {
      const dir = await folder("surface-cli");
      const common = [
        "--embedder",
        "scripted",
        "--state",
        join(dir, "state"),
        "--index",
        join(dir, "idx"),
      ];
      const done = await gidx(["index", "--feed", `${base}/a.xml`, ...common, "--json"]);
      assert.equal(done.written, 1);
      const found = await gidx(["find", "otter", ...common, "--json"]);
      assert.equal(found.hits[0].id, `${base}/a.xml#ga`);
      assert.ok((await cacheFiles(join(dir, "state"))) > 0);
    });

    it("indexes every feed an OPML file lists", async () => {
      const dir = await folder("surface-cli-opml");
      const common = [
        "--embedder",
        "scripted",
        "--state",
        join(dir, "state"),
        "--index",
        join(dir, "idx"),
      ];
      const done = await gidx(["index", "--opml", join(dir, "feeds.opml"), ...common, "--json"]);
      assert.equal(done.written, 2);
      const found = await gidx(["find", "heron", ...common, "--json"]);
      assert.equal(found.hits[0].id, `${base}/b.xml#gb`);
      assert.ok((await cacheFiles(join(dir, "state"))) > 0);
    });
  });

  describe("the MCP index tool", () => {
    const connect = async (dir: string, extra: { publicFetchOnly?: boolean } = {}) => {
      const local = await LocalIndex.open({
        dir: join(dir, "idx"),
        embedder: new ScriptedEmbedder(),
        spaces: [new ScriptedAudioEmbedder()],
        transcriber: new ScriptedTranscriber(),
        fields: { ...FOLDER_FIELDS, ...FEED_FIELDS },
      });
      const ctx = { folder: dir, index: async () => local, state: join(dir, "state"), ...extra };
      const client = new Client({ name: "test-agent", version: "1" });
      const [a, b] = InMemoryTransport.createLinkedPair();
      await Promise.all([createMcpServer(ctx).connect(a), client.connect(b)]);
      return { client, local };
    };

    it("indexes feed URLs", async () => {
      const dir = await folder("surface-mcp");
      const { client, local } = await connect(dir);
      try {
        const r = await call(client, "index", { feeds: [`${base}/a.xml`] });
        assert.equal(r.data.written, 1);
        const found = await local.find({ words: "otter", limit: 3 });
        assert.equal(found.hits[0]?.id, `${base}/a.xml#ga`);
      } finally {
        await client.close();
        await local.close();
      }
    });

    it("indexes the feeds of an OPML file in the folder", async () => {
      const dir = await folder("surface-mcp-opml");
      const { client, local } = await connect(dir);
      try {
        const r = await call(client, "index", { opml: "feeds.opml" });
        assert.equal(r.isError, false);
        const found = await local.find({ words: "heron", limit: 3 });
        assert.equal(found.hits[0]?.id, `${base}/b.xml#gb`);
        const refused = await call(client, "index", { opml: "../outside.opml" });
        assert.equal(refused.isError, true);
      } finally {
        await client.close();
        await local.close();
      }
    });
  });

  describe("over Streamable HTTP", () => {
    it("fetches only from public https addresses", async () => {
      const dir = await folder("surface-http");
      const local = await LocalIndex.open({
        dir: join(dir, "idx"),
        embedder: new ScriptedEmbedder(),
        spaces: [new ScriptedAudioEmbedder()],
        transcriber: new ScriptedTranscriber(),
        fields: { ...FOLDER_FIELDS, ...FEED_FIELDS },
      });
      const handler = mcpHttpHandler(() => ({
        folder: dir,
        index: async () => local,
        state: join(dir, "state"),
      }));
      const client = new Client({ name: "http-agent", version: "1" });
      await client.connect(
        new StreamableHTTPClientTransport(new URL("http://mcp.test/mcp"), {
          fetch: (url, init) => handler(new Request(url, init)),
        }),
      );
      try {
        requests.length = 0;
        for (const feed of [
          "https://127.0.0.1/feed.xml",
          "https://localhost/feed.xml",
          "https://169.254.169.254/feed.xml",
          "https://10.0.0.1/feed.xml",
          `${base}/a.xml`,
        ]) {
          const r = await call(client, "index", { feeds: [feed] });
          assert.equal(r.isError, true, feed);
          assert.equal(r.data.error.code, "invalid_input", feed);
        }
        const viaOpml = await call(client, "index", { opml: "feeds.opml" });
        assert.equal(viaOpml.isError, true);
        assert.equal(viaOpml.data.error.code, "invalid_input");
        assert.deepEqual(requests, []);
      } finally {
        await client.close();
        await local.close();
      }
    });
  });
});

describe("the state and models directories", () => {
  it("take GROVEINDEX_STATE, then the user cache folder", () => {
    assert.equal(defaultStateDir({ GROVEINDEX_STATE: "/s", XDG_CACHE_HOME: "/x" }), "/s");
    assert.equal(defaultStateDir({ XDG_CACHE_HOME: "/x" }), join("/x", "groveindex"));
    if (process.platform !== "win32") {
      assert.equal(defaultStateDir({}), join(homedir(), ".cache", "groveindex"));
    }
  });

  it("keep the models where they were, or under the state directory", () => {
    assert.equal(defaultModelsDir({ GROVEINDEX_MODELS: "/m", GROVEINDEX_STATE: "/s" }), "/m");
    assert.equal(defaultModelsDir({ GROVEINDEX_STATE: "/s" }), join("/s", "models"));
    assert.equal(defaultModelsDir({ XDG_CACHE_HOME: "/x" }), join("/x", "groveindex", "models"));
  });
});
