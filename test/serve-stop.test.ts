import { bearer, keys } from "./helpers/access.ts";
import assert from "node:assert/strict";
import { it, type TestContext } from "node:test";
import { FOLDER_FIELDS } from "../src/folder.ts";
import { LocalIndex } from "../src/local.ts";
import { startServer } from "../src/server.ts";
import { cleanup, tempDir } from "./helpers/fixture.ts";
import { serveProcess } from "./helpers/serve.ts";
import { CountingEmbedder } from "./helpers/source.ts";

class SlowEmbedder extends CountingEmbedder {
  readonly ms: number;
  constructor(ms: number) {
    super();
    this.ms = ms;
  }
  override async embedTexts(texts: string[]) {
    await new Promise((resolve) => setTimeout(resolve, this.ms));
    return super.embedTexts(texts);
  }
}

async function serve(t: TestContext, ms: number, stopTimeoutMs?: number) {
  const dir = await tempDir("serve-stop");
  const index = await LocalIndex.open({
    dir,
    collection: "notes",
    fields: FOLDER_FIELDS,
    embedder: new SlowEmbedder(ms),
  });
  const server = await startServer({ indexes: [index], keys, stopTimeoutMs });
  t.after(async () => {
    await server.close();
    index.close();
    await cleanup(dir);
  });
  return server;
}

const find = (url: string) =>
  fetch(`${url}/v1/find`, {
    method: "POST",
    headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json" },
    body: JSON.stringify({ collections: ["notes"], words: "hello" }),
  });

it("finishes the requests in progress, refuses new ones, then closes", async (t) => {
  const server = await serve(t, 500);
  const running = find(server.url);
  await new Promise((resolve) => setTimeout(resolve, 150));
  const started = Date.now();
  const closing = server.close();
  const after = await find(server.url).then(
    (r) => r.status,
    () => "refused",
  );
  assert.ok(after === 503 || after === "refused", String(after));
  const answer = await running;
  assert.equal(answer.status, 200);
  await closing;
  assert.ok(Date.now() - started >= 250);
});

it("stops waiting for requests in progress after the stop timeout", async (t) => {
  const server = await serve(t, 3000, 100);
  const running = find(server.url).catch(() => undefined);
  await new Promise((resolve) => setTimeout(resolve, 200));
  const started = Date.now();
  await server.close();
  assert.ok(Date.now() - started < 1500);
  await running;
});

// Windows has no such signal: a process sent one is ended at once.
const skip = process.platform === "win32" && "Windows ends the process itself";
it("exits with code 0 on SIGTERM", { skip }, async (t) => {
  const { child, closed } = await serveProcess(t, [], {});
  child.kill("SIGTERM");
  const [code] = await Promise.race([
    closed,
    new Promise<never>((_, reject) => setTimeout(() => reject(new Error("did not exit")), 8000)),
  ]);
  assert.equal(code, 0);
});
