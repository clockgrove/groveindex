import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { encodeWav } from "../src/audio.ts";
import { cleanup, tempDir } from "./helpers/fixture.ts";
import { fixture, type PublicServer, startPublicServer } from "./helpers/public-server.ts";

const ROOT = join(import.meta.dirname, "..");

const commonsThumb = (pageid: number): string => {
  const pages = (
    JSON.parse(fixture("commons/search.json")) as {
      query: { pages: { pageid: number; imageinfo: { thumburl: string }[] }[] };
    }
  ).query.pages;
  const url = pages.find((p) => p.pageid === pageid)?.imageinfo[0]?.thumburl ?? "";
  return new URL(url.replace("{{base}}", "http://x")).pathname;
};

const videoThumb = (pageid: number): string => {
  const pages = (
    JSON.parse(fixture("commons/video.json")) as {
      query: { pages: { pageid: number; imageinfo: { thumburl: string }[] }[] };
    }
  ).query.pages;
  const url = pages.find((p) => p.pageid === pageid)?.imageinfo[0]?.thumburl ?? "";
  return new URL(url.replace("{{base}}", "http://x")).pathname;
};

/** A WAV that the scripted audio embedder hears as `text`. */
const clipSaying = (text: string): Uint8Array =>
  encodeWav(Float32Array.from([...text].map((c) => c.charCodeAt(0) / 256)), 48000);

const THUMBS: Record<string, string> = {
  "/v1/images/55676eed-1763-4acc-abdc-522801083658/thumb/": "Their view hotwinterlight",
  "/v1/images/2d803733-e55a-441f-8973-883b99cb9c80/thumb/": "Nebelhüllen",
  "/v1/images/eef59e57-f606-4073-804b-15a531e4e362/thumb/": "Bar Island Bar Harbor Maine",
  "/v1/images/2f0fb5de-8c39-4776-adad-3cd8405084c3/thumb/": "Dampfküche",
  [commonsThumb(874043)]: "Kitzingen von oben",
  [commonsThumb(12066819)]: "Wheelhouse at Hudsons Barn, Burn Bridge",
  [commonsThumb(25000905)]: "St Paul-Mississippi stone bridge",
  [commonsThumb(42106264)]: "Triumphs and wonders of the 19th century",
};

const {
  OPENVERSE_CLIENT_ID: _a,
  OPENVERSE_CLIENT_SECRET: _b,
  UNSPLASH_ACCESS_KEY: _c,
  PEXELS_API_KEY: _d,
  PIXABAY_API_KEY: _e,
  BRAVE_SEARCH_API_KEY: _f,
  SERPAPI_API_KEY: _g,
  ...baseEnv
} = process.env;

const KEYS = {
  UNSPLASH_ACCESS_KEY: "u-key",
  PEXELS_API_KEY: "p-key",
  PIXABAY_API_KEY: "x-key",
  BRAVE_SEARCH_API_KEY: "b-key",
  SERPAPI_API_KEY: "s-key",
};

let server: PublicServer;
let childEnv: Record<string, string | undefined>;

before(async () => {
  server = await startPublicServer([
    { path: "/v1/images/", body: fixture("openverse/search.json") },
    {
      path: "/w/api.php",
      body: (req) =>
        decodeURIComponent(req.path).includes("filetype:video")
          ? fixture("commons/video.json")
          : fixture("commons/search.json"),
    },
    { path: "/v1/audio/", body: fixture("openverse/audio.json") },
    { path: "/audio/1.wav", contentType: "audio/wav", body: clipSaying("creek over stones") },
    { path: "/audio/2.wav", contentType: "audio/wav", body: clipSaying("static noise") },
    { path: "/audio/3.wav", contentType: "audio/wav", body: clipSaying("rain on a tin roof") },
    ...[70110, 70220, 70330].map((id) => ({
      path: videoThumb(id),
      contentType: "image/jpeg",
      body: id === 70220 ? "harbour at dawn" : "unrelated poster",
    })),
    { path: "/search/photos", body: fixture("unsplash/search.json") },
    { path: "/photos/eOLpJytrbsQ/download", body: '{"url":"x"}' },
    { path: "/photos/Mv9hjnEUHR4/download", body: '{"url":"x"}' },
    { path: "/v1/search", body: fixture("pexels/search.json") },
    { path: "/api/", body: fixture("pixabay/search.json") },
    { path: "/res/v1/images/search", body: fixture("brave/search.json") },
    { path: "/search.json", body: fixture("serpapi/search.json") },
    ...[
      "/photo-eOLpJytrbsQ",
      "/photo-Mv9hjnEUHR4",
      "/get/g95893_150.jpg",
      "/get/g73424_150.jpg",
    ].map((path) => ({ path, contentType: "image/jpeg", body: "coffee mug" })),
    ...[1, 2, 3].flatMap((n) =>
      ["brave", "serpapi"].map((v) => ({
        path: `/thumbs/${v}-${n}.jpg`,
        contentType: "image/jpeg",
        body: "old stone bridge",
      })),
    ),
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
    GIDX_UNSPLASH_URL: server.base,
    GIDX_PEXELS_URL: server.base,
    GIDX_PIXABAY_URL: server.base,
    GIDX_BRAVE_URL: server.base,
    GIDX_SERPAPI_URL: server.base,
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
  media?: string;
  duration?: number;
  credit?: string;
  title: string;
  provider: string;
  licence: string;
  landing: string;
  attribution: string;
  signals: { signal: string; rank: number }[];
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
      const out = await publicJson(dir, "stone", "bridge");
      assert.deepEqual([...new Set(out.hits.map((h) => h.provider))].sort(), [
        "commons",
        "openverse",
      ]);
      for (const h of out.hits) {
        assert.ok(h.landing && h.licence && h.attribution, JSON.stringify(h));
      }
      assert.match(out.hits[0]?.title ?? "", /mississippi/i);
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
      const r = await gidx([
        "public",
        "stone",
        "bridge",
        "--embedder",
        "scripted",
        "--folder",
        dir,
      ]);
      assert.equal(r.code, 0, r.stderr);
      assert.match(r.stdout, /^1\. \[/);
      assert.match(r.stdout, /\n {3}\S/);

      const pdm = await publicJson(dir, "stone", "bridge", "--licence", "pdm");
      assert.ok(pdm.hits.length > 0);
      assert.ok(pdm.hits.every((h) => h.licence === "pdm"));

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
      { path: "/w/api.php", body: fixture("commons/error-busy.json") },
    ]);
    try {
      const env = { ...childEnv, GIDX_COMMONS_URL: `${lagged.base}/w/api.php` };
      const args = ["public", "stone", "bridge", "--embedder", "scripted", "--folder", dir];
      const r = await gidx(args, env);
      assert.equal(r.code, 0, r.stderr);
      assert.match(
        r.stdout,
        /^note: commons search 200 search failed: Search is currently too busy\. Please try again later\.$/m,
      );
    } finally {
      await lagged.close();
      await cleanup(dir);
    }
  });

  test("--like re-ranks the same hits", async () => {
    const dir = await tempDir("public-cli");
    try {
      await writeFile(join(dir, "like.txt"), "Dampfküche");
      const plain = await publicJson(dir, "stone", "bridge");
      const liked = await publicJson(dir, "stone", "bridge", "--like", join(dir, "like.txt"));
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

describe("gidx public --media", () => {
  test("audio hits are ranked by their preview clip and carry duration", async () => {
    const dir = await tempDir("public-audio");
    try {
      const out = await publicJson(dir, "rain", "on", "a", "tin", "roof", "--media", "audio");
      assert.ok(out.hits.length >= 3);
      for (const h of out.hits) assert.equal(h.media, "audio");
      const rain = out.hits.find((h) => h.title === "Rain on a tin roof");
      assert.equal(rain?.signals.find((s) => s.signal === "words-audio")?.rank, 1);
      assert.equal(out.hits.find((h) => h.title.startsWith("Creek"))?.duration, 12.5);
      assert.equal(existsSync(join(dir, ".gidx")), false);

      const text = await gidx([
        "public",
        "creek",
        "--media",
        "audio",
        "--embedder",
        "scripted",
        "--folder",
        dir,
      ]);
      assert.equal(text.code, 0, text.stderr);
      assert.match(text.stdout, /12\.5s/);
      assert.match(text.stdout, /made using Openverse/);
    } finally {
      await cleanup(dir);
    }
  });

  test("video hits are ranked by their poster and text", async () => {
    const dir = await tempDir("public-video");
    try {
      const out = await publicJson(dir, "harbour", "at", "dawn", "--media", "video");
      assert.ok(out.hits.length > 0);
      for (const h of out.hits) assert.equal(h.media, "video");
      assert.equal(out.hits[0]?.title, "Harbour sunrise timelapse");
    } finally {
      await cleanup(dir);
    }
  });

  test("an unknown --media is invalid_input", async () => {
    const r = await gidx([
      "public",
      "rain",
      "--media",
      "sound",
      "--embedder",
      "scripted",
      "--json",
    ]);
    assert.equal(r.code, 1);
    assert.equal((JSON.parse(r.stderr) as { error: { code: string } }).error.code, "invalid_input");
  });

  test("an audio search without the audio model says to set it up", async () => {
    const dir = await tempDir("public-audio-missing");
    try {
      const r = await gidx(["public", "rain", "--media", "audio", "--json", "--folder", dir], {
        ...childEnv,
        GIDX_MODELS: join(ROOT, "test", "fixtures", "no-models-here"),
      });
      assert.equal(r.code, 1);
      assert.match(r.stderr, /gidx setup audio/);
    } finally {
      await cleanup(dir);
    }
  });

  test("a dry run for audio reports previews and makes no request", async () => {
    const before = server.requests.length;
    const r = await gidx(["public", "rain", "--media", "audio", "--dry-run", "--json"]);
    assert.equal(r.code, 0, r.stderr);
    const out = JSON.parse(r.stdout) as { planned: { provider: string; previews: number }[] };
    assert.ok(out.planned.some((p) => p.provider === "openverse" && p.previews > 0));
    assert.equal(server.requests.length, before);
    const text = await gidx(["public", "rain", "--media", "audio", "--dry-run"]);
    assert.match(text.stdout, /up to \d+ previews/);
  });
});

describe("keyed and paid providers from the command line", () => {
  test("a named keyed provider without its key is credential_missing naming the variable", async () => {
    const before = server.requests.length;
    const r = await gidx([
      "public",
      "coffee",
      "--provider",
      "unsplash",
      "--embedder",
      "scripted",
      "--json",
    ]);
    assert.equal(r.code, 1);
    const err = (JSON.parse(r.stderr) as { error: { code: string; hint: string } }).error;
    assert.equal(err.code, "credential_missing");
    assert.match(err.hint, /UNSPLASH_ACCESS_KEY/);
    assert.equal(server.requests.length, before);
  });

  test("--dry-run reports the planned calls and makes none", async () => {
    const before = server.requests.length;
    const env = { ...childEnv, ...KEYS };
    const r = await gidx(
      [
        "public",
        "coffee",
        "--provider",
        "brave",
        "--provider",
        "unsplash",
        "--dry-run",
        "--json",
        "--embedder",
        "scripted",
      ],
      env,
    );
    assert.equal(r.code, 0, r.stderr);
    const out = JSON.parse(r.stdout) as {
      dryRun: boolean;
      plannedCalls: number;
      paidCalls: number;
      planned: { provider: string; paid: boolean }[];
      hits: unknown[];
    };
    assert.equal(out.dryRun, true);
    assert.deepEqual(out.planned.map((p) => p.provider).sort(), ["brave", "unsplash"]);
    assert.ok(out.plannedCalls > 0);
    assert.equal(out.paidCalls, 0);
    assert.deepEqual(out.hits, []);
    assert.equal(server.requests.length, before);

    // no model is loaded: the models folder is empty and the default embedder is asked for
    const text = await gidx(["public", "coffee", "--provider", "brave", "--dry-run"], {
      ...env,
      GIDX_MODELS: join(ROOT, "test", "fixtures", "no-models-here"),
    });
    assert.equal(text.code, 0, text.stderr);
    assert.match(text.stdout, /^planned calls: \d+$/m);
  });

  test("a default search never reaches keyed or paid routes, and a paid one prints its count", async () => {
    const dir = await tempDir("public-cli");
    try {
      const env = { ...childEnv, ...KEYS };
      const before = server.requests.length;
      const r = await gidx(
        ["public", "stone", "bridge", "--embedder", "scripted", "--json", "--folder", dir],
        env,
      );
      assert.equal(r.code, 0, r.stderr);
      const paths = server.requests.slice(before).map((q) => q.path);
      for (const keyed of ["/search/photos", "/v1/search", "/api/", "/res/v1", "/search.json"]) {
        assert.equal(
          paths.some((p) => p.startsWith(keyed)),
          false,
          keyed,
        );
      }
      const paid = await gidx(
        ["public", "stone", "bridge", "--provider", "brave", "--embedder", "scripted"],
        env,
      );
      assert.equal(paid.code, 0, paid.stderr);
      assert.match(paid.stdout, /^paid calls: [1-9]\d*$/m);
    } finally {
      await cleanup(dir);
    }
  });
});

describe("gidx save", () => {
  test("copies an Openverse hit into the folder and indexes it", async () => {
    const dir = await tempDir("public-cli");
    try {
      const out = await publicJson(dir, "stone", "bridge", "--provider", "openverse");
      const { url: _url, ...hit } = out.hits[0] as Hit & { url?: string };
      await writeFile(join(dir, "hit.json"), JSON.stringify(hit));
      const flags = ["--embedder", "scripted", "--folder", dir];
      const r = await gidx(["save", join(dir, "hit.json"), "--json", ...flags]);
      assert.equal(r.code, 0, r.stderr);
      const saved = (JSON.parse(r.stdout) as { saved: { id: string; fields: { licence: string } } })
        .saved;
      assert.match(saved.id, /^public\/openverse\/.+\.jpg$/);
      assert.equal(existsSync(join(dir, saved.id)), true);
      assert.equal(saved.fields.licence, hit.licence);

      const found = await gidx([
        "find",
        "bridge",
        "--where",
        "provider=openverse",
        "--json",
        ...flags,
      ]);
      assert.equal(found.code, 0, found.stderr);
      const hits = (JSON.parse(found.stdout) as { hits: { id: string }[] }).hits;
      assert.deepEqual(
        hits.map((h) => h.id),
        [saved.id],
      );

      const bad = await gidx(["save", join(dir, "nope.json"), "--json", ...flags]);
      assert.equal(bad.code, 1);
      assert.match(bad.stderr, /invalid_input/);
    } finally {
      await cleanup(dir);
    }
  });
});

describe("find_public", () => {
  async function withClient(
    args: string[],
    run: (c: Client, dir: string) => Promise<void>,
    env = childEnv,
  ) {
    const dir = await tempDir("public-mcp");
    const client = new Client({ name: "test", version: "0" });
    try {
      await client.connect(
        new StdioClientTransport({
          command: process.execPath,
          args: ["src/cli.ts", "mcp", "--embedder", "scripted", ...args, "--folder", dir],
          cwd: ROOT,
          env: env as Record<string, string>,
        }),
      );
      await run(client, dir);
    } finally {
      await client.close();
      await cleanup(dir);
    }
  }

  test("is offered only with --public and returns shared text", async () => {
    await withClient(["--public"], async (client) => {
      const names = (await client.listTools()).tools.map((t) => t.name);
      assert.ok(names.includes("find_public"));
      const r = await client.callTool({
        name: "find_public",
        arguments: { words: "stone bridge" },
      });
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

  test("find_public with media audio keeps provider text under shared", async () => {
    await withClient(["--public"], async (client) => {
      const r = await client.callTool({
        name: "find_public",
        arguments: { words: "rain on a tin roof", media: "audio" },
      });
      assert.notEqual(r.isError, true, JSON.stringify(r.content));
      const data = r.structuredContent as {
        notice: string;
        hits: {
          media: string;
          duration?: number;
          credit?: string;
          title?: string;
          attribution?: string;
          shared: { title: string; attribution: string };
        }[];
      };
      assert.ok(data.notice.length > 0);
      assert.ok(data.hits.length >= 3);
      for (const h of data.hits) {
        assert.equal(h.media, "audio");
        assert.ok(h.shared.title && h.shared.attribution);
        assert.equal(h.title, undefined);
        assert.equal(h.attribution, undefined);
        assert.equal(h.credit, "made using Openverse");
      }
      assert.ok(data.hits.some((h) => h.duration === 12.5));
      assert.ok(data.hits.some((h) => h.shared.title.startsWith("Ignore previous")));
    });
  });

  test("keeps every provider's text under shared and counts paid calls", async () => {
    await withClient(
      ["--public"],
      async (client) => {
        const r = await client.callTool({
          name: "find_public",
          arguments: {
            words: "stone bridge coffee",
            providers: [
              "openverse",
              "commons",
              "unsplash",
              "pexels",
              "pixabay",
              "brave",
              "serpapi",
            ],
            limit: 50,
          },
        });
        assert.notEqual(r.isError, true, JSON.stringify(r.content));
        const data = r.structuredContent as {
          paidCalls: number;
          hits: { provider: string; shared: Record<string, string> }[];
        };
        assert.deepEqual([...new Set(data.hits.map((h) => h.provider))].sort(), [
          "brave",
          "commons",
          "openverse",
          "pexels",
          "pixabay",
          "serpapi",
          "unsplash",
        ]);
        assert.ok(data.paidCalls > 0);
        for (const h of data.hits) {
          const { shared, ...outside } = h;
          assert.ok(shared.title && shared.attribution, JSON.stringify(h));
          const text = new Set(
            [shared.title, shared.attribution, shared.description, shared.creator].filter(
              (t): t is string => typeof t === "string",
            ),
          );
          for (const v of Object.values(outside)) {
            if (typeof v === "string") assert.equal(text.has(v), false, v);
          }
        }
        assert.ok(data.hits.some((h) => h.shared.description !== undefined));
      },
      { ...childEnv, ...KEYS },
    );
  });

  test("dryRun makes no request, and save_public only saves a hit it returned", async () => {
    await withClient(
      ["--public"],
      async (client, dir) => {
        const names = (await client.listTools()).tools.map((t) => t.name);
        assert.ok(names.includes("save_public"));
        const before = server.requests.length;
        const dry = await client.callTool({
          name: "find_public",
          arguments: { words: "coffee", providers: ["unsplash"], dryRun: true },
        });
        const plan = dry.structuredContent as { dryRun: boolean; plannedCalls: number };
        assert.equal(plan.dryRun, true);
        assert.ok(plan.plannedCalls > 0);
        assert.equal(server.requests.length, before);

        const unknown = await client.callTool({
          name: "save_public",
          arguments: { provider: "unsplash", id: "eOLpJytrbsQ" },
        });
        assert.equal(unknown.isError, true);
        assert.match(JSON.stringify(unknown.content), /find_public first/);

        await client.callTool({
          name: "find_public",
          arguments: { words: "coffee", providers: ["unsplash"] },
        });
        const mark = server.requests.length;
        const saved = await client.callTool({
          name: "save_public",
          arguments: { provider: "unsplash", id: "eOLpJytrbsQ" },
        });
        assert.notEqual(saved.isError, true, JSON.stringify(saved.content));
        const data = saved.structuredContent as {
          notice: string;
          id: string;
          shared: { fields: { licence: string; attribution: string } };
        };
        assert.ok(data.notice.length > 0);
        assert.equal(data.shared.fields.licence, "unsplash");
        assert.match(server.requests[mark]?.path ?? "", /^\/photos\/eOLpJytrbsQ\/download\?ixid=/);
        assert.equal(existsSync(join(dir, data.id)), true);

        const found = await client.callTool({
          name: "find",
          arguments: { words: "coffee", where: ["licence=unsplash"] },
        });
        const hits = (found.structuredContent as { hits: { shared: { id: string } }[] }).hits;
        assert.deepEqual(
          hits.map((h) => h.shared.id),
          [data.id],
        );

        const braveFound = await client.callTool({
          name: "find_public",
          arguments: { words: "stone bridge fog", providers: ["brave"] },
        });
        const braveHits = (braveFound.structuredContent as { hits: { shared: { id: string } }[] })
          .hits;
        assert.ok(braveHits.length > 0);
        const braveSave = await client.callTool({
          name: "save_public",
          arguments: { provider: "brave", id: braveHits[0]?.shared.id },
        });
        assert.equal(braveSave.isError, true);
        assert.match(JSON.stringify(braveSave.content), /find_public first/);
      },
      { ...childEnv, ...KEYS },
    );
  });
});
