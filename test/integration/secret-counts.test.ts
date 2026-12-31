import assert from "node:assert/strict";
import { utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import {
  FOLDER_FIELDS,
  folderSource,
  GroveIndexClient,
  openIndex,
  startServer,
  syncSource,
  waitForJob,
} from "../../src/index.ts";
import { ScriptedEmbedder } from "../../src/scripted.ts";
import { bearer, keys } from "../helpers/access.ts";
import { cleanupLast, tempDir } from "../helpers/fixture.ts";

const sample = "ghp_" + "aB2".repeat(12);

const heading = "# Deploy " + sample + "\n\n## One\n\nStart here.\n\n## Two\n\nFinish here.";

const simple = "# Deploy " + sample + "\n\nStart here.";
const email = "Subject: Deploy " + sample + "\r\nContent-Type: text/plain\r\n\r\nhello there";

const formatted = "# Password: **hunter2x9**\n\nStart here.";

async function setup(t: TestContext, bodyLimit?: number) {
  const folder = await tempDir("secret-input");
  const dir = await tempDir("secret-index");
  cleanupLast(t, folder, dir);
  const index = await openIndex({
    backend: "local",
    dir,
    embedder: new ScriptedEmbedder(),
    fields: FOLDER_FIELDS,
    removeSecrets: true,
    bodyLimit,
  });
  t.after(() => index.close());
  return { folder, index };
}

async function listed(t: TestContext, location: string) {
  const { folder, index } = await setup(t);
  await writeFile(join(folder, "a.md"), "First document");
  await writeFile(join(folder, "b.md"), location === "text" ? "Deploy " + sample : "Deploy");
  if (location !== "text") {
    const key = location === "field" ? "creator" : "extra";
    await writeFile(join(folder, ".b.md.public.json"), JSON.stringify({ [key]: sample }));
  }
  return (batch: number) => syncSource(index, folderSource(folder), { batch });
}

for (const location of ["text", "field", "sidecar"]) {
  for (const batch of [1, 2]) {
    test(`first sync counts one secret in the ${location} with batch size ${batch}`, async (t) => {
      const sync = await listed(t, location);
      const result = await sync(batch);
      assert.equal(result.written, 2);
      assert.equal(result.secretsRemoved, 1);
    });
  }
  test(`unchanged sync omits the count for the ${location}`, async (t) => {
    const sync = await listed(t, location);
    assert.equal((await sync(2)).written, 2);
    const result = await sync(1);
    assert.equal(result.written, 0);
    assert.ok(!("secretsRemoved" in result));
  });
}

for (const input of ["a listed field", "a heading", "a single heading", "an email subject"]) {
  test(`first sync through the server counts ${input} in only its own job`, async (t) => {
    const { folder, index } = await setup(t);
    await writeFile(join(folder, "a.md"), "First document");
    if (input === "an email subject") await writeFile(join(folder, "b.eml"), email);
    else if (input === "a single heading") await writeFile(join(folder, "b.md"), simple);
    else await writeFile(join(folder, "b.md"), input === "a heading" ? heading : "Second document");
    if (input === "a listed field")
      await writeFile(join(folder, ".b.md.public.json"), JSON.stringify({ creator: sample }));
    const server = await startServer({ indexes: [index], keys, host: "127.0.0.1" });
    try {
      const client = new GroveIndexClient({ url: server.url, key: bearer });
      const result = await syncSource(client, folderSource(folder), { batch: 1, wait: false });
      assert.ok("jobs" in result);
      assert.equal(result.jobs.length, 2);
      const jobs = await Promise.all(result.jobs.map((id) => waitForJob(client, id)));
      assert.deepEqual(
        jobs.map((job) => job.committed),
        [1, 1],
      );
      assert.deepEqual(jobs.map((job) => job.secretsRemoved ?? 0).sort(), [0, 1]);
    } finally {
      await server.close();
    }
  });
}

for (const queued of [false, true]) {
  test(`file put counts one secret from the ${queued ? "queue file" : "prepared document"}`, async (t) => {
    const { folder, index } = await setup(t, 10_000);
    const file = join(folder, "note.txt");
    const body = "notes ".repeat(1000);
    await writeFile(file, body + sample);
    // Each input fits alone. Together their text exceeds the prepared document limit,
    // so only the first stays in memory and the second is converted from the queue.
    const docs = queued
      ? [
          { id: "first", markdown: body },
          { id: "note", file },
        ]
      : [{ id: "note", file }];
    const result = await index.put(docs);
    assert.ok("writtenIds" in result);
    assert.deepEqual(
      result.writtenIds,
      docs.map((d) => d.id),
    );
    assert.equal(result.secretsRemoved, 1);
  });
}

for (const [name, file, content] of [
  ["a heading", "note.md", simple],
  ["a heading once across its subsections", "note.md", heading],
  ["an email subject", "note.eml", email],
] as const)
  test(`first sync counts ${name}`, async (t) => {
    const { folder, index } = await setup(t);
    await writeFile(join(folder, file), content);
    const result = await syncSource(index, folderSource(folder));
    assert.equal(result.secretsRemoved, 1);
    const saved = await index.get({ id: file, text: true });
    assert.ok(saved?.text?.content.includes(file === "note.eml" ? "hello there" : "[secret]"));
    assert.ok(!JSON.stringify(saved).includes(sample));
  });

test("unchanged sync ignores a conversion after only mtime changes", async (t) => {
  const { folder, index } = await setup(t);
  const path = join(folder, "note.md");
  await writeFile(path, "Deploy " + sample);
  const sync = () => syncSource(index, folderSource(folder));
  assert.equal((await sync()).secretsRemoved, 1);
  await utimes(path, 1, 1);
  const result = await sync();
  assert.equal(result.written, 0);
  assert.ok(!("secretsRemoved" in result));
});

for (const doc of [
  { id: "m", markdown: "Deploy " + sample },
  {
    id: "b",
    bytes: Buffer.from("Deploy " + sample).toString("base64"),
    mediaType: "text/markdown",
  },
])
  test(`submit counts only documents written by the job (${doc.mediaType ?? "markdown"})`, async (t) => {
    const { index } = await setup(t);
    await index.put(doc);
    const same = await index.submit({ documents: doc });
    const done = await waitForJob(index, same.job);
    assert.equal(done.embeddedTexts, 0);
    assert.ok(!("secretsRemoved" in done));
    const mixed = await index.submit({ documents: [doc, { ...doc, id: "new" }] });
    assert.equal((await waitForJob(index, mixed.job)).secretsRemoved, 1);
  });

for (const [name, content] of [
  ["mail subject", email],
  ["heading", heading],
  ["formatted heading", formatted],
] as const)
  for (const queued of [false, true]) {
    test(`file put counts a ${name} once from the ${queued ? "queue file" : "prepared document"}`, async (t) => {
      const { folder, index } = await setup(t, 10_000);
      const file = join(folder, content === email ? "note.eml" : "note.md");
      const body = "notes ".repeat(1000);
      await writeFile(file, content + "\n\n" + body);
      const doc = { id: "note", file };
      const result = await index.put(queued ? [{ id: "first", markdown: body }, doc] : doc);
      assert.ok("writtenIds" in result);
      assert.equal(result.secretsRemoved, 1);
    });
  }

test("first sync counts a formatted heading once", async (t) => {
  const { folder, index } = await setup(t);
  await writeFile(join(folder, "note.md"), formatted);
  assert.equal((await syncSource(index, folderSource(folder))).secretsRemoved, 1);
  const saved = await index.get({ id: "note.md", text: true });
  assert.ok(saved?.text?.content.includes("[secret]"));
  assert.ok(!JSON.stringify(saved).includes("hunter2x9"));
});

test("first sync keeps conversion counts on the client for older servers", async (t) => {
  const { folder, index } = await setup(t);
  await writeFile(join(folder, "note.md"), heading);
  const server = await startServer({ indexes: [index], keys, host: "127.0.0.1" });
  try {
    const client = new GroveIndexClient({ url: server.url, key: bearer });
    const describe = client.describe.bind(client);
    client.describe = async () => {
      const description = await describe();
      Reflect.deleteProperty(description, "acceptsSecretCounts");
      return description;
    };
    const sync = client.sync.bind(client);
    client.sync = async (request) => {
      for (const doc of request.documents)
        assert.ok(!Object.hasOwn(doc.content ?? {}, "secretsRemoved"));
      return sync(request);
    };
    assert.equal((await syncSource(client, folderSource(folder))).secretsRemoved, 1);
  } finally {
    await server.close();
  }
});
