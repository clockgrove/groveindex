import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { main } from "../../src/cli.ts";
import { GroveIndexClient, mintToken } from "../../src/client.ts";
import { createSigningKeyPair } from "../../src/keys.ts";
import { FULL_IMAGE } from "../../src/serve-settings.ts";
import { bearer, keys } from "../helpers/access.ts";
import { cleanupLast, tempDir } from "../helpers/fixture.ts";
import { noBucket, realBucket, throughBucket } from "../helpers/bucket.ts";
import { serveEnv } from "../helpers/serve.ts";

const config = JSON.stringify({ keys });
const hosted = "gateway/openai/text-embedding-3-small";

async function folder(t: TestContext) {
  const dir = await tempDir("serve-settings");
  cleanupLast(t, dir);
  return dir;
}

/** Runs `gidx serve` in this process with these variables, to the failure it starts with. */
async function refused(t: TestContext, env: Record<string, string>, flags: string[] = []) {
  for (const [name, value] of Object.entries(env)) {
    const before = process.env[name];
    process.env[name] = value;
    t.after(() => {
      if (before === undefined) delete process.env[name];
      else process.env[name] = before;
    });
  }
  let error = "";
  const code = await main(["serve", "--json", ...flags], {
    stdout: () => {},
    stderr: (text) => {
      error += text;
    },
  });
  for (const name of Object.keys(env)) delete process.env[name];
  assert.equal(code, 1);
  return JSON.parse(error).error;
}

test("serve takes every setting from the environment, and loads its models at once", async (t) => {
  const dir = await folder(t);
  const blobs = join(dir, "blobs");
  const sha256 = createHash("sha256").update("A stone bridge.").digest("hex");
  await mkdir(join(blobs, "sha256"), { recursive: true });
  await writeFile(join(blobs, "sha256", sha256), "A stone bridge.");
  const { url } = await serveEnv(t, {
    GROVEINDEX_CONFIG_JSON: config,
    GROVEINDEX_INDEX: join(dir, "store"),
    GROVEINDEX_COLLECTION: "photos",
    GROVEINDEX_EMBEDDER: "scripted",
    GROVEINDEX_BLOB_SOURCE: blobs,
    GROVEINDEX_BODY_LIMIT: "2000",
    GROVEINDEX_RESTARTS: "2",
    GROVEINDEX_WANTED_REGION: "wnam",
    CLOUDFLARE_REGION: "ENAM",
    CLOUDFLARE_LOCATION: "iad01",
    GROVEINDEX_PORT: "0",
    GROVEINDEX_EMBEDDER_REGION: "",
  });
  const client = new GroveIndexClient({ url, key: bearer, collection: "photos" });
  await client.put({ id: "bridge", sha256, mediaType: "image/png" });
  assert.equal((await client.find({ words: "bridge" })).hits[0]?.id, "bridge");
  const run = { restarts: 2, region: "ENAM", location: "iad01", wantedRegion: "wnam" };
  assert.deepEqual((await client.status()).server, run);
  await assert.rejects(client.put({ id: "big", markdown: "a".repeat(3000) }), {
    code: "payload_too_large",
  });
  let status = 0;
  for (let i = 0; i < 100 && status !== 200; i++) {
    status = (await fetch(`${url}/readyz`)).status;
    if (status !== 200) await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.equal(status, 200);
});

test("serve reads media from a second bucket with the store's credentials", {
  skip: noBucket,
}, async (t) => {
  const { root, endpoint, region, credentials, put } = realBucket(t);
  const body = "A red lantern.";
  const sha256 = createHash("sha256").update(body).digest("hex");
  await put(`media/sha256/${sha256}`, Buffer.from(body));
  const { url } = await serveEnv(t, {
    GROVEINDEX_CONFIG_JSON: config,
    GROVEINDEX_INDEX: await folder(t),
    GROVEINDEX_EMBEDDER: "scripted",
    GROVEINDEX_BLOB_SOURCE: `${root}/media`,
    GROVEINDEX_BLOB_ENDPOINT: endpoint,
    GROVEINDEX_BLOB_REGION: region,
    GROVEINDEX_PORT: "0",
    AWS_ACCESS_KEY_ID: credentials.accessKeyId,
    AWS_SECRET_ACCESS_KEY: credentials.secretAccessKey,
  });
  const client = new GroveIndexClient({ url, key: bearer });
  await client.put({ id: "a", sha256, mediaType: "image/png" });
  assert.equal((await client.find({ words: "lantern" })).hits[0]?.id, "a");
});

test("a server starts with the Cloudflare template's settings, with and without a media bucket", {
  skip: noBucket,
}, async (t) => {
  const { root, endpoint, credentials } = await throughBucket(t);
  const template = await readFile("deploy/cloudflare/wrangler.jsonc", "utf8");
  const { vars } = JSON.parse(template.replace(/^\s*\/\/.*$/gm, "")) as {
    vars: Record<string, string>;
  };
  const filled = {
    ...vars,
    GROVEINDEX_CONFIG_JSON: config,
    GROVEINDEX_COPY: `${root}/index`,
    GROVEINDEX_COPY_ENDPOINT: endpoint,
    GROVEINDEX_EMBEDDER: "scripted",
    GROVEINDEX_PORT: "0",
    AWS_ACCESS_KEY_ID: credentials.accessKeyId,
    AWS_SECRET_ACCESS_KEY: credentials.secretAccessKey,
  };
  assert.equal(vars.GROVEINDEX_SAVED_IN_COPY, "true");
  const media = {
    GROVEINDEX_BLOB_SOURCE: `${root}/media`,
    GROVEINDEX_BLOB_ENDPOINT: endpoint,
    GROVEINDEX_BLOB_REGION: "auto",
  };
  for (const settings of [filled, { ...filled, ...media }]) {
    // The template's Worker hands on only the values that are not empty.
    const env = Object.fromEntries(Object.entries(settings).filter(([, value]) => value !== ""));
    // The image names the folder, on a disk that is new at each start.
    const { url } = await serveEnv(t, { ...env, GROVEINDEX_INDEX: join(await folder(t), "index") });
    assert.equal((await fetch(`${url}/healthz`)).status, 200);
  }
});

test("a hosted embedder's key is read from one fixed variable, and runs only when named", async (t) => {
  const dir = await folder(t);
  const base = {
    GROVEINDEX_CONFIG_JSON: config,
    GROVEINDEX_INDEX: join(dir, "store"),
    GROVEINDEX_PORT: "0",
    GROVEINDEX_EMBEDDER_KEY: "secret",
  };
  const { url } = await serveEnv(t, {
    ...base,
    GROVEINDEX_VARIANT: "slim",
    GROVEINDEX_EMBEDDER: hosted,
    GROVEINDEX_EMBEDDER_DIMENSION: "1536",
  });
  const { spaces } = await new GroveIndexClient({ url, key: bearer }).describe();
  assert.deepEqual(
    spaces.map((space) => [space.paid, space.hosted?.keyEnv]),
    [[true, "GROVEINDEX_EMBEDDER_KEY"]],
  );
  // A key alone chooses nothing: the server wants its own models, which this folder lacks.
  const models = join(dir, "models");
  const error = await refused(t, { ...base, GROVEINDEX_MODELS: models });
  assert.equal(error.code, "model_missing");
});

test("a slim server without a hosted embedder refuses to start", async (t) => {
  const slim = { GROVEINDEX_VARIANT: "slim", GROVEINDEX_CONFIG_JSON: config };
  const unset = await refused(t, slim);
  assert.equal(unset.code, "invalid_input");
  assert.deepEqual(unset.details.variables, ["GROVEINDEX_EMBEDDER", "GROVEINDEX_EMBEDDER_KEY"]);
  const local = await refused(t, { ...slim, GROVEINDEX_EMBEDDER: "siglip2" });
  assert.equal(local.code, "model_missing");
  assert.equal(local.details.image, FULL_IMAGE);
  const next = { GROVEINDEX_EMBEDDER: hosted, GROVEINDEX_EMBEDDER_KEY: "secret" };
  const later = await refused(t, { ...slim, ...next, GROVEINDEX_NEXT_EMBEDDER: "siglip2" });
  assert.equal(later.code, "model_missing");
  assert.match(later.hint, /GROVEINDEX_NEXT_EMBEDDER/);
});

test("the command line wins over the environment, and a bad setting is named", async (t) => {
  const scripted = { GROVEINDEX_CONFIG_JSON: config, GROVEINDEX_EMBEDDER: "scripted" };
  const flags = ["--body-limit", "0"];
  const error = await refused(t, { ...scripted, GROVEINDEX_BODY_LIMIT: "1000" }, flags);
  assert.match(error.message, /bodyLimit/);
  const retention = await refused(t, { ...scripted, GROVEINDEX_ALLOW_RETENTION: "yes" });
  assert.match(retention.message, /GROVEINDEX_ALLOW_RETENTION/);
  assert.match((await refused(t, { GROVEINDEX_EMBEDDER: "scripted" })).message, /--config-json/);
  const keyless = await refused(t, { ...scripted, GROVEINDEX_NEXT_EMBEDDER: hosted });
  assert.match(keyless.message, /--next-embedder-key-env/);
});

test("serve declares the configuration's fields, and tokens are limited by them", async (t) => {
  const signing = createSigningKeyPair({
    maxTokenLifetimeS: 300,
    baseFilter: [{ field: "state", op: "=", value: "published" }],
    fieldTypes: { groupId: "string" },
  });
  const { url } = await serveEnv(t, {
    GROVEINDEX_CONFIG_JSON: JSON.stringify({
      keys,
      signingKeys: [signing.entry],
      tokenLifetimeCeilingS: 300,
      fields: { state: "string", groupId: "string" },
    }),
    GROVEINDEX_INDEX: join(await folder(t), "store"),
    GROVEINDEX_EMBEDDER: "scripted",
    GROVEINDEX_PORT: "0",
  });
  const writer = new GroveIndexClient({ url, key: bearer });
  await writer.put([
    { id: "ours", markdown: "red lantern", fields: { state: "published", groupId: "g7" } },
    { id: "theirs", markdown: "red lantern", fields: { state: "published", groupId: "g8" } },
    { id: "draft", markdown: "red lantern", fields: { state: "draft", groupId: "g7" } },
  ]);
  const found = async (key: string) =>
    (await new GroveIndexClient({ url, key }).find({ words: "lantern" })).hits
      .map((hit) => hit.id)
      .sort();
  assert.deepEqual(await found(bearer), ["draft", "ours", "theirs"]);
  const token = await mintToken({
    privateKey: signing.secret,
    keyId: signing.entry.keyId,
    expiresAt: Math.floor(Date.now() / 1000) + 120,
    filter: [{ field: "groupId", op: "=", value: "g7" }],
  });
  assert.deepEqual(await found(token), ["ours"]);
});

test("serve refuses a configuration with a wrong field or an unknown entry", async (t) => {
  const store = join(await folder(t), "store");
  for (const [entry, message] of [
    [{ fields: { state: "text" } }, /"state" has unknown type "text"/],
    [{ fields: { size: "string" } }, /built-in field "size" is a number, not a string/],
    [{ field: { state: "string" } }, /unknown entry "field"/],
  ] as const) {
    const error = await refused(t, {
      GROVEINDEX_CONFIG_JSON: JSON.stringify({ keys, ...entry }),
      GROVEINDEX_INDEX: store,
      GROVEINDEX_EMBEDDER: "scripted",
      GROVEINDEX_PORT: "0",
    });
    assert.equal(error.code, "invalid_input");
    assert.match(error.message, message);
  }
});

test("serve makes its index folder and is ready before anything is saved", async (t) => {
  const dir = join(await folder(t), "new", "index");
  const { url } = await serveEnv(t, {
    GROVEINDEX_CONFIG_JSON: config,
    GROVEINDEX_INDEX: dir,
    GROVEINDEX_EMBEDDER: "scripted",
    GROVEINDEX_PORT: "0",
  });
  let status = 0;
  for (let i = 0; i < 100 && status !== 200; i++) {
    status = (await fetch(`${url}/readyz`)).status;
    if (status !== 200) await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.equal(status, 200);
});
