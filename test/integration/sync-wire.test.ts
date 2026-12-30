import assert from "node:assert/strict";
import { test } from "node:test";
import { createKey, startServer } from "../../src/index.ts";
import { LocalIndex } from "../../src/local.ts";
import type { SyncDocument } from "../../src/contract/sync.ts";
import { waitForJob } from "../../src/portable.ts";
import { CHARACTERS } from "../../src/passages.ts";
import { sha256Hex } from "../../src/source.ts";
import { openClient } from "../helpers/client.ts";
import { cleanup, tempDir } from "../helpers/fixture.ts";
import { CountingEmbedder, FIELDS } from "../helpers/source.ts";

class PassageEmbedder extends CountingEmbedder {
  readonly passageModel = CHARACTERS;
}

const documents: SyncDocument[] = [
  {
    id: "titled",
    uri: "urn:titled",
    version: "1",
    text: "plain body",
    passageTitle: "Quillfeather",
    content: {
      sha256: sha256Hex("titled"),
      views: [{ view: "body", kind: "text", sha256: sha256Hex("plain body"), text: "plain body" }],
    },
  },
  {
    id: "viewed",
    uri: "urn:viewed",
    version: "1",
    text: "whole document words",
    textInViews: true,
    passageTitle: "Marlinspike",
    content: {
      sha256: sha256Hex("viewed"),
      views: [
        {
          view: "part",
          kind: "text",
          sha256: sha256Hex("a view about lanterns"),
          text: "a view about lanterns",
        },
      ],
    },
  },
];

test("sync through a server keeps passageTitle and textInViews", async (t) => {
  const direct = await tempDir("sync-wire-direct");
  const remote = await tempDir("sync-wire-remote");
  const open = (dir: string) =>
    LocalIndex.open({ dir, collection: "one", fields: FIELDS, embedder: new PassageEmbedder() });
  const local = await open(direct);
  const behind = await open(remote);
  const key = createKey({ scope: "write", label: "writer" });
  const variable = "GIDX_TEST_SYNC_WIRE";
  process.env[variable] = key.secret;
  const server = await startServer({ indexes: [behind], keys: [key.entry] });
  t.after(async () => {
    delete process.env[variable];
    await server.close();
    await local.close();
    await behind.close();
    await cleanup(direct, remote);
  });
  const client = await openClient({ url: server.url, keyVariable: variable, collection: "one" });
  await local.sync({ documents });
  const synced = await client.sync({ documents });
  if ("job" in synced) await waitForJob(client, synced.job);

  for (const words of ["quillfeather", "marlinspike", "lanterns", "whole document", "plain body"]) {
    const query = { words, mode: "keyword" as const, passages: 3 };
    const expected = await local.find(query);
    const actual = await client.find(query);
    assert.deepEqual(
      actual.hits.map((h) => ({ id: h.id, view: h.view, text: h.text })),
      expected.hits.map((h) => ({ id: h.id, view: h.view, text: h.text })),
      words,
    );
  }
  const title = await client.find({ words: "quillfeather", mode: "keyword" });
  assert.deepEqual(
    title.hits.map((h) => h.id),
    ["titled"],
  );
  assert.deepEqual(await client.get({ id: "viewed" }), await local.get({ id: "viewed" }));
});

test("sync through a server keeps the whole provenance", async (t) => {
  const direct = await tempDir("sync-wire-prov-direct");
  const remote = await tempDir("sync-wire-prov-remote");
  const open = (dir: string) =>
    LocalIndex.open({ dir, collection: "one", fields: FIELDS, embedder: new PassageEmbedder() });
  const local = await open(direct);
  const behind = await open(remote);
  const key = createKey({ scope: "write", label: "writer" });
  const variable = "GIDX_TEST_SYNC_WIRE_PROVENANCE";
  process.env[variable] = key.secret;
  const server = await startServer({ indexes: [behind], keys: [key.entry] });
  t.after(async () => {
    delete process.env[variable];
    await server.close();
    await local.close();
    await behind.close();
    await cleanup(direct, remote);
  });
  const client = await openClient({ url: server.url, keyVariable: variable, collection: "one" });
  const documents: SyncDocument[] = [
    {
      id: "traced",
      uri: "urn:traced",
      version: "1",
      text: "traced body",
      content: {
        sha256: sha256Hex("traced"),
        views: [
          { view: "body", kind: "text", sha256: sha256Hex("traced body"), text: "traced body" },
        ],
      },
      provenance: {
        via: "mcp",
        sourceUri: "https://example.test/traced",
        retrievedAt: "2026-01-02T03:04:05.000Z",
        pushedAt: "2026-01-02T03:04:06.000Z",
        client: { name: "test-client", version: "1.2.3" },
        sourcePath: "/tmp/traced.txt",
        sha256: sha256Hex("traced"),
        size: 6,
        mediaType: "text/plain",
        converter: { id: "plain", revision: "1" },
      },
    },
  ];
  await local.sync({ documents });
  const synced = await client.sync({ documents });
  if ("job" in synced) await waitForJob(client, synced.job);

  const query = { words: "traced", mode: "keyword" as const };
  const stored = (await behind.find(query)).hits.map((h) => h.provenance);
  assert.equal(stored[0]?.sourcePath, "/tmp/traced.txt");
  // A server hides the path of the machine it indexes on, so reads compare without it.
  const expected = (await local.find(query)).hits.map(({ provenance }) => {
    const { sourcePath: _path, ...rest } = provenance;
    return rest;
  });
  const actual = (await client.find(query)).hits.map((h) => h.provenance);
  assert.equal(expected.length, 1);
  assert.deepEqual(actual, expected);
  assert.deepEqual(actual[0]?.client, { name: "test-client", version: "1.2.3" });
  assert.equal(actual[0]?.via, "mcp");
});
