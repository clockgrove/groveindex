import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  buildMediaManifest,
  commonsLicence,
  find,
  openverseLicence,
  resolveClip,
  stripTags,
} from "../../bench/media/build-manifest.ts";
import { attribution, checkMediaManifest } from "../../bench/media/manifest.ts";
import { cleanup, tempDir } from "../helpers/fixture.ts";

const body = new TextEncoder().encode("pretend ogg bytes");
const sha = createHash("sha256").update(body).digest("hex");

const openverse = (license: string) => ({
  title: "Rain on a roof",
  url: "https://upload.example.org/a/rain.OGG",
  creator: "A. Recorder",
  license,
  license_version: "4.0",
  license_url: `https://creativecommons.org/licenses/${license}/4.0/`,
  foreign_landing_url: "https://commons.example.org/File:Rain.ogg",
  duration: 12345.6,
});

const commons = (shortName: string) => ({
  query: {
    pages: {
      "42": {
        imageinfo: [
          {
            url: "https://upload.example.org/b/harbour.webm",
            duration: 8.12345,
            descriptionurl: "https://commons.example.org/File:Harbour.webm",
            extmetadata: {
              LicenseShortName: { value: shortName },
              Artist: { value: '<a href="//x">B.  Filmer</a>\n<span> &amp; Co</span>' },
              ObjectName: { value: "Harbour at dawn" },
            },
          },
        ],
      },
    },
  },
});

const served = (answers: Record<string, unknown>, calls: string[] = []): typeof fetch =>
  (async (url: string) => {
    calls.push(url);
    if (url.startsWith("https://upload.example.org/")) return new Response(body);
    const key = Object.keys(answers).find((k) => url.includes(k));
    return key ? Response.json(answers[key]) : new Response("no", { status: 404 });
  }) as unknown as typeof fetch;

describe("licence mapping", () => {
  it("takes CC0 and CC BY only", () => {
    assert.equal(openverseLicence("cc0", "1.0", undefined)?.license, "CC0");
    assert.equal(
      openverseLicence("by", "3.0", undefined)?.licenseUrl,
      "https://creativecommons.org/licenses/by/3.0/",
    );
    assert.equal(openverseLicence("by-sa", "4.0", undefined), undefined);
    assert.equal(commonsLicence("CC0", undefined)?.licenseVersion, "1.0");
    assert.equal(commonsLicence("CC BY 4.0", "https://x.org/l")?.licenseUrl, "https://x.org/l");
    assert.equal(commonsLicence("CC BY-SA 4.0", undefined), undefined);
    assert.equal(commonsLicence("Public domain", undefined), undefined);
  });
});

describe("resolveClip", () => {
  it("pins the sha256 and bytes of an Openverse CC BY clip", async () => {
    const clip = await resolveClip(
      { id: "rain-on-roof", kind: "sound", openverse: "abc" },
      { fetch: served({ "/v1/audio/abc/": openverse("by") }) },
    );
    assert.equal(clip.file, "rain-on-roof.ogg");
    assert.equal(clip.sha256, sha);
    assert.equal(clip.bytes, body.length);
    assert.equal(clip.durationS, 12.346);
    assert.equal(clip.license, "CC BY");
    assert.equal(clip.foundVia, "openverse");
  });

  it("resolves a Commons CC0 clip with a plain-text artist", async () => {
    const clip = await resolveClip(
      { id: "harbour", kind: "video", commons: "File:Harbour.webm" },
      { fetch: served({ "commons.wikimedia.org": commons("CC0 1.0") }) },
    );
    assert.equal(clip.creator, "B. Filmer & Co");
    assert.equal(clip.file, "harbour.webm");
    assert.equal(clip.durationS, 8.123);
    assert.equal(clip.licenseUrl, "https://creativecommons.org/publicdomain/zero/1.0/");
    assert.equal(clip.foundVia, "commons");
  });

  it("refuses share-alike clips, naming the clip", async () => {
    await assert.rejects(
      resolveClip(
        { id: "harbour", kind: "video", commons: "File:Harbour.webm" },
        { fetch: served({ "commons.wikimedia.org": commons("CC BY-SA 4.0") }) },
      ),
      /harbour.*CC BY-SA 4.0/,
    );
    await assert.rejects(
      resolveClip(
        { id: "rain-on-roof", kind: "sound", openverse: "abc" },
        { fetch: served({ "/v1/audio/abc/": openverse("by-sa") }) },
      ),
      /rain-on-roof.*by-sa/,
    );
  });
});

describe("buildMediaManifest", () => {
  it("builds a manifest that passes the check, caches the clip and has attribution", async () => {
    const dir = await tempDir("media-build");
    try {
      const manifest = await buildMediaManifest(
        {
          clips: [
            { id: "rain-on-roof", kind: "sound", openverse: "abc" },
            { id: "harbour", kind: "video", commons: "File:Harbour.webm" },
          ],
          queries: [
            {
              id: "q-rain",
              kind: "sound",
              words: "rain on a roof",
              matches: [{ clip: "rain-on-roof", startS: 1, endS: 5 }],
            },
          ],
        },
        {
          fetch: served({
            "/v1/audio/abc/": openverse("by"),
            "commons.wikimedia.org": commons("CC BY 4.0"),
          }),
          clipsDir: dir,
        },
      );
      assert.deepEqual(checkMediaManifest(manifest), []);
      const text = attribution(manifest);
      for (const c of manifest.clips)
        assert.ok(text.includes(c.creator) && text.includes(c.landingUrl));
      assert.deepEqual(
        manifest.clips.map((c) => c.id),
        ["rain-on-roof", "harbour"],
      );
      assert.deepEqual(new Uint8Array(await readFile(join(dir, "rain-on-roof.ogg"))), body);
    } finally {
      await cleanup(dir);
    }
  });

  it("throws listing manifest problems", async () => {
    await assert.rejects(
      buildMediaManifest(
        {
          clips: [{ id: "rain-on-roof", kind: "sound", openverse: "abc" }],
          queries: [
            {
              id: "q",
              kind: "sound",
              words: "rain",
              matches: [{ clip: "ghost", startS: 0, endS: 1 }],
            },
          ],
        },
        { fetch: served({ "/v1/audio/abc/": openverse("cc0") }) },
      ),
      /ghost/,
    );
  });
});

describe("stripTags", () => {
  it("decodes entities once, so an escaped entity stays as written", () => {
    assert.equal(stripTags("<b>A &amp;lt; B</b> &amp; C &#039;x&#39;"), "A &lt; B & C 'x'");
  });
});

describe("throttled hosts", () => {
  it("waits as Retry-After asks and tries again until the clip arrives", async () => {
    const waits: number[] = [];
    let throttled = 2;
    const inner = served({ "/v1/audio/abc/": openverse("by") });
    const f = (async (url: string, init?: RequestInit) => {
      if (url.startsWith("https://upload.example.org/") && throttled-- > 0)
        return new Response("slow down", { status: 429, headers: { "Retry-After": "3" } });
      return inner(url, init);
    }) as unknown as typeof fetch;
    const clip = await resolveClip(
      { id: "rain-on-roof", kind: "sound", openverse: "abc" },
      { fetch: f, sleep: async (ms) => void waits.push(ms) },
    );
    assert.equal(clip.sha256, sha);
    assert.deepEqual(waits, [3000, 3000]);
  });

  it("--find reports a candidate it could not check and skips only a refused licence", async () => {
    const printed: string[] = [];
    const warned: string[] = [];
    const search = {
      query: {
        search: [{ title: "File:Ok.webm" }, { title: "File:Sa.webm" }, { title: "File:Down.webm" }],
      },
    };
    const f = (async (url: string) => {
      const u = decodeURIComponent(url).replace(/\+/g, " ");
      if (u.includes("list=search")) return Response.json(search);
      if (u.includes("File:Ok.webm")) return Response.json(commons("CC BY 4.0"));
      if (u.includes("File:Sa.webm")) return Response.json(commons("CC BY-SA 4.0"));
      return new Response("gone", { status: 500 });
    }) as unknown as typeof fetch;
    await find("video", "harbour", {
      fetch: f,
      sleep: async () => {},
      print: (...parts) => void printed.push(parts.join(" ")),
      warn: (line) => void warned.push(line),
    });
    assert.equal(printed.length, 1);
    assert.match(printed[0]!, /^File:Ok\.webm /);
    assert.equal(warned.length, 1);
    assert.match(warned[0]!, /^File:Down\.webm: not checked, .*answered 500/);
  });
});
