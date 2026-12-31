import assert from "node:assert/strict";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { wrapMarkdown } from "../../src/canonical.ts";
import { main } from "../../src/cli.ts";
import {
  FOLDER_FIELDS,
  folderSource,
  openIndex,
  waitForJob,
  WEB_FIELDS,
  syncSource,
  webSource,
} from "../../src/index.ts";
import { tryLock } from "../../src/ledger-lock.ts";
import { ScriptedEmbedder } from "../../src/scripted.ts";
import { GroveIndexClient } from "../../src/client.ts";
import { ScriptedCapture } from "../../src/web/scripted-capture.ts";
import { serveWeb } from "../helpers/web.ts";
import { bearer } from "../helpers/access.ts";
import { serveCli } from "../helpers/serve.ts";
import { sha256Hex } from "../../src/source.ts";
import { cleanup, cleanupLast, tempDir } from "../helpers/fixture.ts";

const sample = "ghp_" + "aB2".repeat(12);
const markdown = `# Deploy\n\nUse ${sample} here.`;
const html = {
  mediaType: "text/html",
  bytes: Buffer.from(`<p>Deploy ${sample}</p>`).toString("base64"),
};
const fields = { label: sample, tags: ["other", sample] };

async function setup(t: TestContext, on = true, source?: ReturnType<typeof folderSource>) {
  const dir = await tempDir("remove-secrets");
  const inputs: string[] = [];
  class Recording extends ScriptedEmbedder {
    readonly passageModel = { window: 512, count: (s: string) => s.length };
    override embedTexts(texts: string[]) {
      inputs.push(...texts);
      return super.embedTexts(texts);
    }
  }
  const index = await openIndex({
    backend: "local",
    dir,
    fields: source ? FOLDER_FIELDS : { label: "string", tags: "strings" },
    ...(source && { source }),
    embedder: new Recording(),
    ...(on && { removeSecrets: true }),
  });
  t.after(async () => {
    await index.close();
    await cleanup(dir);
  });
  const expected = on ? "[secret]" : sample;
  const check = (value: unknown) => {
    const s = JSON.stringify(value);
    assert.ok(s?.includes(expected));
    assert.equal(s.includes(sample), !on);
  };
  const stored = async (id: string) => {
    check((await index.get({ id, text: true }))?.text?.content);
    const hit = (
      await index.find({ words: "deploy", filter: [{ field: "id", op: "=", value: id }] })
    ).hits[0];
    assert.equal(hit?.id, id);
    check(hit.text);
    check(inputs);
    inputs.length = 0;
  };
  const count = (result: object, n = 1) => {
    if (on) assert.equal(Reflect.get(result, "secretsRemoved"), n);
    else assert.ok(!("secretsRemoved" in result));
  };
  return { index, dir, inputs, expected, stored, count, check };
}

test("opening settings", async (t) => {
  const { index } = await setup(t);
  assert.equal((await index.describe()).removeSecrets, true);
  const out: string[] = [];
  const io = { stdout: (s: string) => out.push(s), stderr: () => {} };
  const folder = await tempDir("cli-secrets");
  cleanupLast(t, folder);
  assert.equal(
    await main(
      [
        "--folder",
        folder,
        "--state",
        folder,
        "--embedder",
        "scripted",
        "--remove-secrets",
        "status",
      ],
      io,
    ),
    0,
  );
  assert.match(out.join(""), /removeSecrets: true/);
  const url = await serveCli(t, ["--index", join(folder, "store"), "--state", folder], {
    GROVEINDEX_REMOVE_SECRETS: "true",
  });
  const client = new GroveIndexClient({ url, key: bearer });
  assert.equal((await client.describe()).removeSecrets, true);
  const result = await client.put({ id: "inline", markdown });
  assert.equal(Reflect.get(result, "secretsRemoved"), 1);
  const saved = await client.get({ id: "inline", text: true });
  assert.ok(saved?.text);
  assert.ok(saved.text.content.includes("[secret]"));
  assert.ok(!saved.text.content.includes(sample));
});

async function inline(t: TestContext, on = true) {
  const { index, stored, count } = await setup(t, on);
  count(await index.put({ id: "a", markdown }));
  await stored("a");
  const doc = wrapMarkdown(markdown);
  doc.segments = [{ start: 0, end: markdown.length, anchors: [] }];
  count(await index.put({ id: "canonical", document: doc, metadata: { nested: [sample] } }), 2);
  await stored("canonical");
  assert.ok(
    JSON.stringify((await index.get({ id: "canonical" }))?.metadata)?.includes(
      on ? "[secret]" : sample,
    ),
  );
  assert.ok(doc.markdown.includes(sample));
}
test("inline put", (t) => inline(t));

async function queueFiles(dir: string) {
  return fileContents(join(dir, "queue"));
}

async function fileContents(root: string) {
  const files = await readdir(root, { recursive: true, withFileTypes: true });
  const contents = await Promise.all(
    files.filter((f) => f.isFile()).map((f) => readFile(join(f.parentPath, f.name), "utf8")),
  );
  assert.ok(contents.length);
  return contents.join("");
}

async function queued(t: TestContext, on = true) {
  const { index, stored, count, dir, check } = await setup(t, on);
  const lock = tryLock(dir, "prepare");
  assert.ok(lock);
  let job: string;
  let fieldsJob: string;
  try {
    const submitted = await index.submit({ documents: { id: "job", markdown } });
    job = submitted.job;
    assert.equal(submitted.outcome, "running");
    assert.ok(!("secretsRemoved" in submitted));
    const extra = await index.submit({
      documents: {
        id: "fields",
        document: wrapMarkdown(markdown),
        fields,
        metadata: { nested: [sample] },
      },
    });
    fieldsJob = extra.job;
    assert.ok(!("secretsRemoved" in extra));
    await index.controlJob(extra.job, "pause");
    check(await queueFiles(dir));
    const db = new DatabaseSync(join(dir, "ledger.db"), { readOnly: true });
    try {
      const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all();
      assert.ok(tables.length);
      for (const { name } of tables) {
        const rows = db.prepare(`SELECT * FROM "${name}"`).all();
        if (on) assert.ok(!JSON.stringify(rows).includes(sample));
      }
    } finally {
      db.close();
    }
  } finally {
    lock.release();
  }
  const done = await waitForJob(index, job);
  assert.equal(done.outcome, "committed");
  count(done);
  await index.controlJob(fieldsJob, "resume");
  count(await waitForJob(index, fieldsJob), 4);
  await stored("job");
  const text = `Deploy again ${sample}`;
  const sha256 = sha256Hex(text);
  const sync = await index.sync({
    documents: [
      {
        id: "sync",
        uri: "doc://sync",
        version: "1",
        content: { sha256, views: [{ kind: "text", view: "body", text, sha256 }] },
      },
    ],
  });
  count(sync);
  await stored("sync");
  const converted = await index.submit({ documents: { id: "html", ...html } });
  count(await waitForJob(index, converted.job));
  await stored("html");
}
test("queued submit and sync", (t) => queued(t));

async function values(t: TestContext, on = true) {
  const { index, expected, count } = await setup(t, on);
  count(await index.put({ id: "a", markdown: "Deploy", fields }), 2);
  assert.deepEqual((await index.get({ id: "a" }))?.fields, {
    label: expected,
    tags: ["other", expected],
  });
  await index.patch("a", { label: "new " + sample, tags: [sample] });
  assert.deepEqual((await index.get({ id: "a" }))?.fields, {
    label: "new " + expected,
    tags: [expected],
  });
}
test("field values", (t) => values(t));

async function heading(t: TestContext, on = true) {
  const { index, expected, inputs, check } = await setup(t, on);
  const result = await index.put({ id: "a", markdown: `# Deploy ${sample}\n\nStart here.` });
  if (!on) assert.ok(!("secretsRemoved" in result));
  check((await index.get({ id: "a", text: true }))?.text?.content);
  check(inputs);
  assert.ok(
    inputs.some((text) => text.includes(`Deploy ${expected}\n`) && text.includes("Start here.")),
  );
}
test("heading context", (t) => heading(t));

async function converted(t: TestContext, on = true) {
  const { index, stored, count } = await setup(t, on);
  count(await index.put({ id: "html", ...html }));
  await stored("html");
}
test("converted HTML", (t) => converted(t));

async function unchanged(t: TestContext, on = true) {
  const { index, stored } = await setup(t, on);
  const doc = { id: "a", markdown };
  await index.put(doc);
  const result = await index.put(doc);
  assert.ok("unchangedIds" in result);
  assert.deepEqual(result.unchangedIds, ["a"]);
  assert.deepEqual(result.writtenIds, []);
  await stored("a");
}
test("unchanged input", (t) => unchanged(t));

async function words(t: TestContext, on = true) {
  const { index, inputs, expected, check } = await setup(t, on);
  await index.put({ id: "a", markdown: "Deploy" });
  inputs.length = 0;
  await index.find({ words: sample });
  check(inputs);
  assert.ok(inputs.includes(expected));
}
test("find words", (t) => words(t));

test("default behaviour", async (t) => {
  const { index } = await setup(t, false);
  assert.ok(!(await index.describe()).removeSecrets);
  for (const exercise of [inline, queued, values, heading, converted, unchanged, words])
    await exercise(t, false);
});

test("addresses", async (t) => {
  const { index, dir } = await setup(t);
  const uri = "doc://" + sample;
  const sourceUri = "https://example.test/" + sample;
  await index.put({ id: sample, uri, sourceUri, markdown: "Deploy" });
  const hit = (await index.find({ words: "deploy" })).hits[0]!;
  assert.ok(hit.id === sample && hit.uri === uri && hit.provenance.sourceUri === sourceUri);
  const lock = tryLock(dir, "prepare");
  assert.ok(lock);
  try {
    const { job } = await index.submit({
      documents: { id: "url", url: sourceUri, mediaType: "text/html" },
    });
    await index.controlJob(job, "pause");
    assert.ok((await queueFiles(dir)).includes(sourceUri));
  } finally {
    lock.release();
  }
});

test("rejects a local removal policy with --server", async () => {
  const errors: string[] = [];
  const code = await main(["--server", "http://127.0.0.1:1", "--remove-secrets", "status"], {
    stdout: () => {},
    stderr: (s) => errors.push(s),
  });
  assert.notEqual(code, 0);
  assert.match(errors.join(""), /--remove-secrets cannot be used with --server/);
});

test("folder index counts replacements during conversion", async (t) => {
  const folder = await tempDir("secret-folder");
  const state = await tempDir("secret-state");
  cleanupLast(t, folder, state);
  for (const name of ["one", "two", "three"])
    await writeFile(join(folder, name + ".md"), name + " " + markdown);
  const out: string[] = [];
  const code = await main(
    [
      "--folder",
      folder,
      "--state",
      state,
      "--embedder",
      "scripted",
      "--remove-secrets",
      "index",
      "--json",
    ],
    { stdout: (s) => out.push(s), stderr: () => {} },
  );
  assert.equal(code, 0);
  assert.equal(JSON.parse(out.join("")).secretsRemoved, 3);
});

test("an attached folder cleans before caching and cutting passages", async (t) => {
  const folder = await tempDir("secret-source");
  const stateDir = await tempDir("secret-cache");
  cleanupLast(t, folder, stateDir);
  const marker = "private material";
  const block = [
    "-----BEGIN PRIVATE KEY-----",
    (marker + " ").repeat(120),
    "-----END PRIVATE KEY-----",
  ].join("\n\n");
  await writeFile(join(folder, "note.md"), "# Deploy\n\n" + block + "\n\nDone.");
  const { index, inputs } = await setup(t, true, folderSource(folder, { stateDir }));
  const result = await index.find({ words: "deploy" });
  assert.equal(result.hits[0]?.id, "note.md");
  const saved = await index.get({ id: "note.md", text: true });
  for (const text of [
    saved?.text?.content,
    inputs.join(" "),
    await fileContents(join(stateDir, "conversions", "documents")),
  ]) {
    assert.ok(text);
    assert.ok(text.includes("[secret]"));
    assert.ok(!text.includes(marker));
  }
});

test("canonical warnings retain anchor references and clean messages", async (t) => {
  const { index, count } = await setup(t);
  const document = wrapMarkdown("Deploy");
  document.anchors.push({ id: sample, page: 1 });
  document.warnings.push({ code: "notice", message: sample, anchor: sample });
  count(await index.put({ id: "warn", document }));
  assert.equal((await index.get({ id: "warn" }))?.id, "warn");
});

for (const fallback of [false, true])
  test(
    fallback
      ? "web sync counts a heading used as the fallback title once"
      : "web sync cleans the capture before saving passages",
    async (t) => {
      const stateDir = await tempDir("secret-web");
      const dir = await tempDir("secret-web-index");
      const web = await serveWeb({
        "/page": {
          html: fallback
            ? `<h1>Deploy ${sample}</h1><p>Start here.</p>`
            : `<title>Deploy</title><article><p>Use ${sample} here. ${"Some body text. ".repeat(20)}</p></article>`,
        },
      });
      t.after(() => web.close());
      const index = await openIndex({
        backend: "local",
        dir,
        embedder: new ScriptedEmbedder(),
        fields: WEB_FIELDS,
        removeSecrets: true,
      });
      t.after(async () => {
        await index.close();
        await cleanup(dir, stateDir);
      });
      const url = web.url("/page");
      const source = webSource({
        stateDir,
        urls: [url],
        viewport: { width: 32, height: 24 },
        capture: () => new ScriptedCapture(),
      });
      const result = await syncSource(index, source);
      assert.equal(result.secretsRemoved, 1);
      const cached = await fileContents(join(stateDir, "web", "pages"));
      assert.ok(cached.includes("[secret]"));
      assert.ok(!cached.includes(sample));
      assert.ok((await index.get({ id: url, text: true }))?.text?.content.includes("[secret]"));
    },
  );
