import assert from "node:assert/strict";
import { test } from "node:test";
import { createKey } from "../../src/keys.ts";
import { LanceStore } from "../../src/lance-store.ts";
import { LocalIndex } from "../../src/local.ts";
import { ScriptedEmbedder } from "../../src/scripted.ts";
import { startServer } from "../../src/server.ts";
import { cleanup, tempDir } from "../helpers/fixture.ts";

test("a filtered key never gets a version it may not read, saved during its request", async (t) => {
  const dir = await tempDir("access-race");
  const embedder = new ScriptedEmbedder();
  const fields = { group: "string", since: "version" } as const;
  const store = await LanceStore.open(dir, { embedders: [embedder], fields });
  const index = await LocalIndex.open({ dir, collection: "notes", fields, embedder, store });
  const writer = createKey({ scope: "write", label: "" });
  const readers = [
    createKey({
      scope: "read",
      label: "",
      baseFilter: [{ field: "group", op: "=", value: "a" }],
      fieldTypes: { group: "string" },
    }),
    createKey({
      scope: "read",
      label: "",
      baseFilter: [{ field: "since", op: "<", value: "9" }],
      fieldTypes: { since: "version" },
    }),
  ];
  const server = await startServer({
    keys: [writer.entry, ...readers.map((reader) => reader.entry)],
    indexes: [index],
    log: () => {},
  });
  t.after(async () => {
    await server.close();
    await index.close();
    await cleanup(dir);
  });
  const call = async (key: string, op: string, body: object) => {
    const response = await fetch(`${server.url}/v1/collections/notes/${op}`, {
      method: "POST",
      headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    return { status: response.status, text: await response.text() };
  };
  const put = async (words: string, group: string, since: string) => {
    const document = { id: "memo", markdown: `${words} lantern`, fields: { group, since } };
    assert.equal((await call(writer.secret, "put", { documents: [document] })).status, 200);
  };
  const words = { words: "lantern", mode: "keyword" };
  const requests: [string, object][] = [
    ["find", { ...words, context: 1000 }],
    ["find", { ...words, include: ["documentText"] }],
    ["find", { ...words, passages: 3 }],
    ["get", { id: "memo", text: {} }],
    ["list", {}],
  ];
  // The private version is saved before each of the reads that a request makes in turn.
  const reads = ["query", "scan", "names"] as const;
  const real = reads.map((name) => store[name].bind(store) as (...args: unknown[]) => unknown);
  let left = Number.POSITIVE_INFINITY;
  let writing: Promise<void> | undefined;
  const due = async () => {
    if (writing === undefined && --left === 0) {
      writing = put("PRIVATE", "b", "10");
      await writing;
    }
  };
  t.mock.method(store, "query", async (...args: unknown[]) => {
    await due();
    return real[0]!(...args);
  });
  for (const at of [1, 2])
    t.mock.method(store, reads[at]!, async function* (...args: unknown[]) {
      await due();
      yield* real[at]!(...args) as AsyncIterable<unknown>;
    });
  for (const { secret } of readers)
    for (const [op, body] of requests) {
      let raced = 0;
      for (let nth = 1; ; nth++) {
        left = Number.POSITIVE_INFINITY;
        await put("public", "a", "1");
        assert.match((await call(secret, op, body)).text, /memo/);
        writing = undefined;
        left = nth;
        const { text } = await call(secret, op, body);
        const written = writing !== undefined;
        writing = Promise.resolve();
        assert.doesNotMatch(
          text,
          /PRIVATE|"b"|"10"/,
          `${op} ${JSON.stringify(body)}, before its read ${nth}: ${text}`,
        );
        writing = undefined;
        if (!written) break;
        raced++;
      }
      assert.ok(raced > 0, `${op} was raced`);
    }
});
