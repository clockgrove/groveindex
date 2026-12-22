import assert from "node:assert/strict";
import { test } from "node:test";
import { createKey, startServer } from "../src/index.ts";
import { LocalIndex } from "../src/local.ts";
import { type SyncDocument, waitForJob } from "../src/contract.ts";
import { CHARACTERS } from "../src/passages.ts";
import { sha256Hex } from "../src/source.ts";
import { openClient } from "./helpers/client.ts";
import { cleanup, tempDir } from "./helpers/fixture.ts";
import { CountingEmbedder, FIELDS } from "./helpers/source.ts";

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
      views: [{ view: "body", kind: "text", sha256: sha256Hex("body"), text: "plain body" }],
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
          sha256: sha256Hex("part"),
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
    local.close();
    behind.close();
    await cleanup(direct, remote);
  });
  const client = await openClient({ url: server.url, keyVariable: variable, collection: "one" });
  await local.sync({ documents });
  const synced = await client.sync({ documents });
  if (synced.job) await waitForJob(client, synced.job);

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
