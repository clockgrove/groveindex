import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { hostedEmbedder } from "../src/hosted/embedder.ts";

const fixture = (name: string) =>
  JSON.parse(readFileSync(new URL(`./fixtures/bedrock/${name}.json`, import.meta.url), "utf8"));
const TITAN_IMAGE = fixture("titan-embed-image-response");
const NOVA = fixture("nova-embed-response");
const THROTTLED = fixture("throttling-response");

const BEARER = "bearer-key-value";
const SENTINEL = "sentinel-must-not-be-used";
const TEAM_ACCESS = "AKIATEAMPROFILE00001";
const REGION = "eu-west-1";

const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]);
const wav = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x41, 0x56, 0x45]);
const mp4 = new Uint8Array([0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70, 0x6d, 0x70, 0x34, 0x32]);

const padded = (seed: number[], dim: number) => [...seed, ...new Array(dim - seed.length).fill(0)];

interface Seen {
  method: string;
  hostname: string;
  path: string;
  headers: Record<string, string>;
  // biome-ignore lint/suspicious/noExplicitAny: the request bodies are asserted field by field
  body: Record<string, any>;
}

type Reply = { statusCode: number; headers?: Record<string, string>; json: unknown };

/** The SDK's HTTP handler contract: `handle(request)` resolves `{ response }`. */
function handler(respond: (seen: Seen, dim: number) => Reply, delayMs = 0) {
  const seen: Seen[] = [];
  let inFlight = 0;
  let peak = 0;
  return {
    seen,
    get peak() {
      return peak;
    },
    async handle(request: {
      method: string;
      hostname: string;
      path: string;
      headers: Record<string, string>;
      body: string;
    }) {
      const headers: Record<string, string> = {};
      for (const [k, v] of Object.entries(request.headers)) headers[k.toLowerCase()] = String(v);
      const s: Seen = {
        method: request.method,
        hostname: request.hostname,
        path: request.path,
        headers,
        body: JSON.parse(request.body),
      };
      seen.push(s);
      inFlight++;
      peak = Math.max(peak, inFlight);
      if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
      inFlight--;
      const reply = respond(s, 0);
      return {
        response: {
          statusCode: reply.statusCode,
          headers: { "content-type": "application/json", ...reply.headers },
          body: new TextEncoder().encode(JSON.stringify(reply.json)),
        },
      };
    },
    updateHttpClientConfig() {},
    httpHandlerConfigs: () => ({}),
    destroy() {},
  };
}

const ok = (template: unknown, dim: number): Reply => {
  const t = structuredClone(template) as {
    embedding?: number[];
    embeddings?: { embedding: number[] }[];
  };
  if (t.embedding) t.embedding = padded(t.embedding, dim);
  for (const e of t.embeddings ?? []) e.embedding = padded(e.embedding, dim);
  return { statusCode: 200, json: t };
};

const TITAN = "amazon.titan-embed-image-v1";
const NOVA_ID = "amazon.nova-2-multimodal-embeddings-v1:0";

function embedder(
  model: string,
  h: ReturnType<typeof handler>,
  extra: Record<string, unknown> = {},
) {
  return hostedEmbedder(
    {
      route: "bedrock",
      vendor: "amazon",
      model,
      region: REGION,
      key: { keyEnv: "BEDROCK_KEY" },
      env: { BEDROCK_KEY: BEARER },
      ...extra,
    } as never,
    { requestHandler: h },
  );
}

describe("bedrock route", () => {
  const saved: Record<string, string | undefined> = {};
  let dir: string;
  const sentinelVars = [
    "AWS_ACCESS_KEY_ID",
    "AWS_SECRET_ACCESS_KEY",
    "AWS_SESSION_TOKEN",
    "AWS_BEARER_TOKEN_BEDROCK",
    "AWS_PROFILE",
    "AWS_REGION",
    "AWS_ENDPOINT_URL",
    "AWS_ENDPOINT_URL_BEDROCK_RUNTIME",
    "AWS_CONFIG_FILE",
    "AWS_SHARED_CREDENTIALS_FILE",
  ];

  beforeEach(() => {
    for (const k of sentinelVars) saved[k] = process.env[k];
    dir = mkdtempSync(join(tmpdir(), "bedrock-"));
    mkdirSync(dir, { recursive: true });
    const credentials = join(dir, "credentials");
    writeFileSync(
      credentials,
      [
        "[default]",
        `aws_access_key_id = ${SENTINEL}-default-key`,
        `aws_secret_access_key = ${SENTINEL}-default-secret`,
        "[team]",
        `aws_access_key_id = ${TEAM_ACCESS}`,
        "aws_secret_access_key = team-secret-value",
        "",
      ].join("\n"),
    );
    const config = join(dir, "config");
    writeFileSync(config, `[default]\nregion = ${SENTINEL}-region\n`);
    process.env.AWS_SHARED_CREDENTIALS_FILE = credentials;
    process.env.AWS_CONFIG_FILE = config;
    process.env.AWS_ACCESS_KEY_ID = `${SENTINEL}-env-key`;
    process.env.AWS_SECRET_ACCESS_KEY = `${SENTINEL}-env-secret`;
    process.env.AWS_SESSION_TOKEN = `${SENTINEL}-env-session`;
    process.env.AWS_BEARER_TOKEN_BEDROCK = `${SENTINEL}-env-bearer`;
    process.env.AWS_PROFILE = `${SENTINEL}-profile`;
    process.env.AWS_REGION = `${SENTINEL}-region`;
    process.env.AWS_ENDPOINT_URL = `https://${SENTINEL}.example.invalid`;
    process.env.AWS_ENDPOINT_URL_BEDROCK_RUNTIME = `https://${SENTINEL}.example.invalid`;
  });

  afterEach(() => {
    for (const k of sentinelVars) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    rmSync(dir, { recursive: true, force: true });
  });

  const noSentinel = (s: Seen) => {
    const wire = JSON.stringify([s.hostname, s.path, s.headers]);
    assert.ok(!wire.includes(SENTINEL), wire);
  };

  it("titan image: text and image requests carry the documented bodies", async () => {
    const h = handler((_s, _d) => ok(TITAN_IMAGE, 256));
    const e = embedder(TITAN, h, { dimension: 256 });
    const [t] = await e.embedTexts(["a boat"]);
    const [i] = await e.embedImages!([png]);
    assert.equal(h.seen.length, 2);
    for (const s of h.seen) {
      assert.equal(s.method, "POST");
      assert.equal(s.hostname, `bedrock-runtime.${REGION}.amazonaws.com`);
      assert.equal(s.path, `/model/${TITAN}/invoke`);
      noSentinel(s);
    }
    assert.deepEqual(h.seen[0]?.body, {
      inputText: "a boat",
      embeddingConfig: { outputEmbeddingLength: 256 },
    });
    assert.deepEqual(h.seen[1]?.body, {
      inputImage: Buffer.from(png).toString("base64"),
      embeddingConfig: { outputEmbeddingLength: 256 },
    });
    for (const v of [t!, i!]) {
      assert.equal(v.length, 256);
      assert.ok(Math.abs(v[0]! - 0.6) < 1e-6 && Math.abs(v[1]! - 0.8) < 1e-6);
    }
    assert.deepEqual(e.inputs, ["text", "image"]);
  });

  it("titan text v2 sends dimensions and normalize", async () => {
    const h = handler(() => ok(fixture("titan-embed-text-response"), 512));
    await embedder("amazon.titan-embed-text-v2:0", h, { dimension: 512 }).embedTexts(["x"]);
    assert.deepEqual(h.seen[0]?.body, { inputText: "x", dimensions: 512, normalize: true });
  });

  it("sends to the caller's baseURL over the region's host", async () => {
    const h = handler(() => ok(TITAN_IMAGE, 256));
    await embedder(TITAN, h, {
      dimension: 256,
      baseURL: "https://bedrock-runtime.us-east-1.amazonaws.com",
    }).embedTexts(["a"]);
    assert.equal(h.seen.length, 1);
    assert.equal(h.seen[0]?.hostname, "bedrock-runtime.us-east-1.amazonaws.com");
    assert.equal(h.seen[0]?.path, `/model/${TITAN}/invoke`);
    noSentinel(h.seen[0]!);
  });

  it("nova: each modality has its documented body, one request per input", async () => {
    const h = handler(() => ok(NOVA, 1024));
    const e = embedder(NOVA_ID, h, { dimension: 1024 });
    assert.deepEqual(e.inputs, ["text", "image", "audio", "video"]);
    assert.deepEqual(e.hosted.inputs, ["text", "image", "document", "audio", "video"]);
    await e.embedTexts(["one", "two"]);
    await e.embedImages?.([png]);
    await e.embedDocuments?.([png]);
    await e.embedAudio?.([wav]);
    await e.embedVideo?.([mp4]);
    assert.equal(h.seen.length, 6);
    for (const s of h.seen) {
      assert.equal(s.path, "/model/amazon.nova-2-multimodal-embeddings-v1%3A0/invoke");
      assert.equal(s.hostname, `bedrock-runtime.${REGION}.amazonaws.com`);
      noSentinel(s);
    }
    const b64 = (b: Uint8Array) => Buffer.from(b).toString("base64");
    const head = { schemaVersion: "nova-multimodal-embed-v1", taskType: "SINGLE_EMBEDDING" };
    const common = { embeddingPurpose: "GENERIC_INDEX", embeddingDimension: 1024 };
    const find = (key: string) => h.seen.filter((s) => key in s.body.singleEmbeddingParams);
    const texts = find("text");
    assert.deepEqual(texts.map((s) => s.body.singleEmbeddingParams.text.value).sort(), [
      "one",
      "two",
    ]);
    assert.deepEqual(texts[0]?.body, {
      ...head,
      singleEmbeddingParams: {
        ...common,
        text: { truncationMode: "END", value: texts[0]?.body.singleEmbeddingParams.text.value },
      },
    });
    const images = find("image");
    assert.deepEqual(images[0]?.body, {
      ...head,
      singleEmbeddingParams: {
        ...common,
        image: { format: "png", detailLevel: "STANDARD_IMAGE", source: { bytes: b64(png) } },
      },
    });
    assert.deepEqual(images[1]?.body.singleEmbeddingParams.image.detailLevel, "DOCUMENT_IMAGE");
    assert.deepEqual(find("audio")[0]?.body, {
      ...head,
      singleEmbeddingParams: { ...common, audio: { format: "wav", source: { bytes: b64(wav) } } },
    });
    assert.deepEqual(find("video")[0]?.body, {
      ...head,
      singleEmbeddingParams: {
        ...common,
        video: {
          format: "mp4",
          embeddingMode: "AUDIO_VIDEO_COMBINED",
          source: { bytes: b64(mp4) },
        },
      },
    });
  });

  it("runs at most four calls at once, more than one, and keeps order", async () => {
    const h = handler((s) => {
      const n = Number(s.body.singleEmbeddingParams.text.value);
      return ok({ embeddings: [{ embeddingType: "TEXT", embedding: [1, n + 1] }] }, 256);
    }, 20);
    const e = embedder(NOVA_ID, h, { dimension: 256 });
    const texts = Array.from({ length: 10 }, (_, i) => String(i));
    const out = await e.embedTexts(texts);
    assert.equal(h.seen.length, 10);
    assert.ok(h.peak > 1 && h.peak <= 4, `peak ${h.peak}`);
    out.forEach((v, i) => {
      assert.ok(Math.abs(v[1]! / v[0]! - (i + 1)) < 1e-4, `vector ${i} is in order`);
    });
  });

  it("keyEnv mode sends the key as a bearer token and never the default chain", async () => {
    const h = handler(() => ok(TITAN_IMAGE, 1024));
    await embedder(TITAN, h).embedTexts(["a"]);
    const s = h.seen[0]!;
    assert.equal(s.headers.authorization, `Bearer ${BEARER}`);
    assert.equal(s.hostname, `bedrock-runtime.${REGION}.amazonaws.com`);
    noSentinel(s);
    assert.ok(!JSON.stringify(s.headers).includes("AWS4-HMAC"));
  });

  it("profile mode signs with the named profile only", async () => {
    const h = handler(() => ok(TITAN_IMAGE, 1024));
    const e = embedder(TITAN, h, { key: { profile: "team" }, env: {} });
    assert.deepEqual(
      { profile: e.hosted.profile, keyEnv: e.hosted.keyEnv },
      { profile: "team", keyEnv: undefined },
    );
    await e.embedTexts(["a"]);
    const s = h.seen[0]!;
    assert.ok(
      s.headers.authorization?.startsWith(`AWS4-HMAC-SHA256 Credential=${TEAM_ACCESS}/`),
      s.headers.authorization,
    );
    noSentinel(s);
    assert.ok(!JSON.stringify(s.headers).includes("Bearer"));
    assert.ok(!JSON.stringify(s.headers).includes(BEARER));
  });

  it("refuses a profile on another route and a wrong number of key forms", () => {
    const h = handler(() => ok(TITAN_IMAGE, 1024));
    const base = { route: "openai", vendor: "openai", model: "text-embedding-3-small" } as const;
    const code = (f: () => unknown) => {
      try {
        f();
      } catch (e) {
        return (e as { code: string }).code;
      }
      return undefined;
    };
    assert.equal(
      code(() => hostedEmbedder({ ...base, key: { profile: "team" } })),
      "invalid_input",
    );
    for (const key of [{}, { keyEnv: "" }, { profile: "" }, { keyEnv: "K", profile: "team" }]) {
      assert.equal(
        code(() => embedder(TITAN, h, { key, env: { K: "v" } })),
        "invalid_input",
        JSON.stringify(key),
      );
    }
    assert.equal(h.seen.length, 0);
  });

  it("accepts each allowed dimension and refuses another before any call", async () => {
    const allowed: [string, number[], number][] = [
      [TITAN, [1024, 384, 256], 512],
      [NOVA_ID, [3072, 1024, 384, 256], 512],
    ];
    for (const [model, dims, bad] of allowed) {
      const h = handler((_s) => ok(model === TITAN ? TITAN_IMAGE : NOVA, 0));
      for (const dim of dims) {
        const hh = handler(() => ok(model === TITAN ? TITAN_IMAGE : NOVA, dim));
        await embedder(model, hh, { dimension: dim }).embedTexts(["a"]);
        const body = hh.seen[0]!.body;
        const sent =
          model === TITAN
            ? body.embeddingConfig.outputEmbeddingLength
            : body.singleEmbeddingParams.embeddingDimension;
        assert.equal(sent, dim);
      }
      assert.throws(
        () => embedder(model, h, { dimension: bad }),
        (e: unknown) => (e as { code: string }).code === "invalid_input",
      );
      assert.equal(h.seen.length, 0);
    }
  });

  it("refuses an audio or video format Bedrock does not take before any call", async () => {
    const h = handler(() => ok(NOVA, 3072));
    const e = embedder(NOVA_ID, h);
    const junk = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
    for (const call of [e.embedAudio?.([junk]), e.embedVideo?.([junk]), e.embedImages?.([junk])]) {
      await assert.rejects(
        call!,
        (err: unknown) => (err as { code: string }).code === "invalid_input",
      );
    }
    assert.equal(h.seen.length, 0);
  });

  it("retries a throttling response, then maps it to rate_limited with retryAfterMs", async () => {
    const h = handler(() => ({
      statusCode: 429,
      headers: { "x-amzn-errortype": "ThrottlingException", "retry-after": "2" },
      json: THROTTLED,
    }));
    await assert.rejects(
      embedder(TITAN, h).embedTexts(["a"]),
      (err: unknown) =>
        (err as { code: string }).code === "rate_limited" &&
        (err as { details: { retryAfterMs?: number } }).details.retryAfterMs === 2000,
    );
    assert.equal(h.seen.length, 3);
  });

  it("a model with no request shape or a missing region is invalid_input", async () => {
    const h = handler(() => ok(TITAN_IMAGE, 1024));
    await assert.rejects(
      embedder("amazon.unknown-model", h, { dimension: 8 }).embedTexts(["a"]),
      (err: unknown) => (err as { code: string }).code === "invalid_input",
    );
    await assert.rejects(
      embedder(TITAN, h, { region: undefined }).embedTexts(["a"]),
      (err: unknown) => (err as { code: string }).code === "invalid_input",
    );
    assert.equal(h.seen.length, 0);
  });
});
