import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, it } from "node:test";
import { fetchClips, retryAfterMs } from "../../bench/media/fetch.ts";
import {
  attribution,
  checkMediaManifest,
  MEDIA_FORMAT,
  MEDIA_KINDS,
  type MediaManifest,
  readMediaManifest,
} from "../../bench/media/manifest.ts";
import { cleanup, tempDir } from "../helpers/fixture.ts";

const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");
const body = new TextEncoder().encode("not really audio");

const manifest = (): MediaManifest => ({
  format: MEDIA_FORMAT,
  clips: [
    {
      id: "rain-roof",
      kind: "sound",
      file: "rain-roof.ogg",
      url: "https://example.org/rain.ogg",
      sha256: sha(body),
      bytes: body.length,
      durationS: 30,
      license: "CC0",
      licenseVersion: "1.0",
      licenseUrl: "https://creativecommons.org/publicdomain/zero/1.0/",
      creator: "A. Recorder",
      title: "Rain on a roof",
      landingUrl: "https://example.org/rain",
      foundVia: "openverse",
    },
    {
      id: "harbour-clip",
      kind: "video",
      file: "harbour-clip.webm",
      url: "https://example.org/harbour.webm",
      sha256: "a".repeat(64),
      bytes: 10,
      durationS: 12,
      license: "CC BY",
      licenseVersion: "4.0",
      licenseUrl: "https://creativecommons.org/licenses/by/4.0/",
      creator: "B. Filmer",
      title: "Harbour at dawn",
      landingUrl: "https://commons.example.org/harbour",
      foundVia: "commons",
    },
  ],
  queries: [
    {
      id: "q-rain",
      kind: "sound",
      words: "rain falling on a roof",
      matches: [{ clip: "rain-roof", startS: 2, endS: 8 }],
    },
  ],
});

const refused = (edit: (m: MediaManifest) => void): string => {
  const m = manifest();
  edit(m);
  return checkMediaManifest(m).join("\n");
};

describe("media manifest checks", () => {
  it("passes a sound manifest", () => {
    assert.deepEqual(checkMediaManifest(manifest()), []);
  });

  it("reports each refusal", () => {
    assert.match(
      refused((m) => ((m.clips[0] as { license: string }).license = "CC BY-SA")),
      /licence CC BY-SA/,
    );
    assert.match(
      refused((m) => (m.clips[0]!.sha256 = "XYZ")),
      /sha256/,
    );
    assert.match(
      refused((m) => (m.clips[1]!.id = "rain-roof")),
      /duplicate clip rain-roof/,
    );
    assert.match(
      refused((m) => (m.clips[0]!.file = "other.ogg")),
      /file must be rain-roof/,
    );
    assert.match(
      refused((m) => (m.clips[0]!.file = "rain-roof.webm")),
      /not an audio type/,
    );
    assert.match(
      refused((m) => (m.clips[1]!.file = "harbour-clip.ogg")),
      /not a video type/,
    );
    assert.match(
      refused((m) => (m.queries[0]!.matches[0]!.clip = "ghost")),
      /ghost/,
    );
    assert.match(
      refused((m) => (m.queries[0]!.matches[0]!.endS = 31)),
      /past its 30s/,
    );
    assert.match(
      refused((m) => (m.queries[0]!.matches[0]!.startS = 8)),
      /startS < endS/,
    );
    assert.match(
      refused((m) => (m.queries[0]!.matches = [])),
      /no matches/,
    );
    assert.match(
      refused((m) => ((m as { format: string }).format = "x/2")),
      /format must be/,
    );
  });

  it("readMediaManifest throws on problems and reads a sound file", async () => {
    const dir = await tempDir("media-manifest");
    try {
      const bad = manifest();
      bad.queries[0]!.matches = [];
      await writeFile(join(dir, "bad.json"), JSON.stringify(bad));
      await assert.rejects(readMediaManifest(join(dir, "bad.json")), /no matches/);
      await writeFile(join(dir, "good.json"), JSON.stringify(manifest()));
      assert.deepEqual(await readMediaManifest(join(dir, "good.json")), manifest());
    } finally {
      await cleanup(dir);
    }
  });

  it("attribution names every clip's title, creator, licence and landing page", () => {
    const text = attribution(manifest());
    for (const c of manifest().clips)
      for (const part of [c.title, c.creator, c.license, c.licenseUrl, c.landingUrl])
        assert.ok(text.includes(part), part);
  });
});

describe("retryAfterMs", () => {
  it("reads seconds or an HTTP date, else falls back, and caps the wait", () => {
    const now = Date.parse("2026-12-20T10:00:00Z");
    assert.equal(retryAfterMs("12", 2000, now), 12_000);
    assert.equal(retryAfterMs("Sun, 20 Dec 2026 10:00:30 GMT", 2000, now), 30_000);
    assert.equal(retryAfterMs(null, 2000, now), 2000);
    assert.equal(retryAfterMs("soon", 2000, now), 2000);
    assert.equal(retryAfterMs("86400", 2000, now), 300_000);
  });
});

describe("fetchClips", () => {
  const answer = (calls: string[], data: Uint8Array): typeof fetch =>
    (async (url: string) => {
      calls.push(url);
      return new Response(data);
    }) as unknown as typeof fetch;

  it("writes each clip as its file, then reuses the cache without fetching", async () => {
    const dir = await tempDir("media-fetch");
    try {
      const clip = manifest().clips[0]!;
      const calls: string[] = [];
      assert.equal(await fetchClips([clip], dir, { fetch: answer(calls, body) }), dir);
      assert.deepEqual(new Uint8Array(await readFile(join(dir, "rain-roof.ogg"))), body);
      await fetchClips([clip], dir, { fetch: answer(calls, body) });
      assert.deepEqual(calls, [clip.url]);
    } finally {
      await cleanup(dir);
    }
  });

  it("removes a cached file the clips do not name", async () => {
    const dir = await tempDir("media-fetch");
    try {
      const clip = manifest().clips[0]!;
      await writeFile(join(dir, "dropped-clip.ogg"), body);
      await fetchClips([clip], dir, { fetch: answer([], body) });
      assert.deepEqual(await readdir(dir), [clip.file]);
    } finally {
      await cleanup(dir);
    }
  });

  it("fails naming the clip when its host stalls past the timeout", async () => {
    const dir = await tempDir("media-fetch");
    try {
      const clip = manifest().clips[0]!;
      const stall = ((_url: string, init?: RequestInit) =>
        new Promise((_, reject) =>
          init?.signal?.addEventListener("abort", () => reject(init.signal?.reason)),
        )) as unknown as typeof fetch;
      await assert.rejects(
        fetchClips([clip], dir, { fetch: stall, timeoutMs: 20 }),
        /rain-roof.*no answer within 20 ms/,
      );
    } finally {
      await cleanup(dir);
    }
  });

  it("waits out 429 and 503, honouring Retry-After, then fails naming the clip", async () => {
    const dir = await tempDir("media-fetch");
    try {
      const clip = manifest().clips[0]!;
      const waits: number[] = [];
      const statuses = [429, 503, 200];
      const throttled = (async () => {
        const status = statuses.shift()!;
        return status === 200
          ? new Response(body)
          : new Response("busy", { status, headers: status === 429 ? { "Retry-After": "7" } : {} });
      }) as unknown as typeof fetch;
      const sleep = async (ms: number) => void waits.push(ms);
      await fetchClips([clip], dir, { fetch: throttled, sleep });
      assert.deepEqual(waits, [7000, 4000]);
      assert.deepEqual(new Uint8Array(await readFile(join(dir, clip.file))), body);
      const always = (async () => new Response("busy", { status: 429 })) as unknown as typeof fetch;
      await rm(join(dir, clip.file));
      await assert.rejects(
        fetchClips([clip], dir, { fetch: always, sleep, retries: 2 }),
        /rain-roof.*answered 429/,
      );
    } finally {
      await cleanup(dir);
    }
  });

  it("refuses a byte-count or sha256 mismatch and writes no file", async () => {
    const dir = await tempDir("media-fetch");
    try {
      const clip = manifest().clips[0]!;
      await assert.rejects(
        fetchClips([clip], dir, { fetch: answer([], body.slice(1)) }),
        /rain-roof.*bytes/,
      );
      const same = new TextEncoder().encode("not really audio".replace("n", "m"));
      await assert.rejects(
        fetchClips([clip], dir, { fetch: answer([], same) }),
        /rain-roof.*sha256/,
      );
      assert.equal(existsSync(join(dir, "rain-roof.ogg")), false);
    } finally {
      await cleanup(dir);
    }
  });
});

describe("the committed media bench set", () => {
  const dir = join(import.meta.dirname, "../..", "bench", "media");
  const committed = () => readMediaManifest(join(dir, "manifest.json"));
  const sources = async (): Promise<{ clips: { id: string }[]; queries: unknown[] }> =>
    JSON.parse(await readFile(join(dir, "sources.json"), "utf8"));

  it("passes the manifest checks and holds clips and queries of every kind", async () => {
    const m = await committed();
    for (const kind of MEDIA_KINDS) {
      assert.ok(
        m.clips.some((c) => c.kind === kind),
        `no ${kind} clip`,
      );
      assert.ok(
        m.queries.some((q) => q.kind === kind),
        `no ${kind} query`,
      );
    }
  });

  it("holds only CC0 and CC BY clips found through Openverse or Commons", async () => {
    for (const c of (await committed()).clips) {
      assert.ok(["CC0", "CC BY"].includes(c.license), `${c.id}: ${c.license}`);
      assert.ok(["openverse", "commons"].includes(c.foundVia), `${c.id}: ${c.foundVia}`);
    }
  });

  it("matches sources.json and its attribution file", async () => {
    const m = await committed();
    const s = await sources();
    assert.deepEqual(
      m.clips.map((c) => c.id),
      s.clips.map((c) => c.id),
    );
    assert.deepEqual(m.queries, s.queries);
    assert.equal(await readFile(join(dir, "ATTRIBUTION.md"), "utf8"), attribution(m));
  });
});
