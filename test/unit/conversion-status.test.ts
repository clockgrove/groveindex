import assert from "node:assert/strict";
import { stat, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { it, type TestContext } from "node:test";
import { defaultRegistry } from "@clockgrove/groveconvert";
import { folderConversions } from "../../src/conversion.ts";
import { cleanup, tempDir } from "../helpers/fixture.ts";

async function upgradedPage(t: TestContext) {
  const root = await tempDir("page");
  const stateDir = await tempDir("state");
  t.after(() => cleanup(root, stateDir));
  const id = "page.html";
  const path = join(root, id);
  const bytes = Buffer.from("<html><body><p>Amber hills</p></body></html>");
  await writeFile(path, bytes);
  await utimes(path, 1, 2);
  const info = await stat(path);
  const html = await defaultRegistry().select("text/html");
  const page = (revision: string) => ({ ...html, id: "page-html", revision });
  const first = folderConversions(root, {
    stateDir,
    converters: [page("1")],
    convertWith: ["page-html"],
  });
  const loaded = await first.load(id, info, bytes);
  assert.ok(loaded.document);
  await first.persist();
  const next = () => folderConversions(root, { stateDir, converters: [page("2")] });
  return { id, path, info, bytes, next, html };
}

it("reports the built-in fallback when the revised converter is no longer named", async (t) => {
  const { id, info, bytes, next, html } = await upgradedPage(t);
  const { stale } = await next().status();
  const forecast = await next().forecast([
    { id, relPath: id, stat: info, read: async () => bytes },
  ]);
  assert.deepEqual(forecast.ids, [id]);
  const run = await next().load(id, info, bytes);
  assert.ok(run.document);
  assert.equal(run.plan.converter?.id, html.id);
  const current = `${html.id}@${html.revision}`;
  assert.equal(run.plan.converter.revision, html.revision);
  assert.deepEqual(stale, [
    {
      id,
      converter: "page-html",
      revision: "1",
      current,
      reason: "converter_revised",
      message: `Converted by page-html@1; the next index re-converts it with ${current}.`,
    },
  ]);
});

it("leaves the unchanged page unread during status", async (t) => {
  const { path, next } = await upgradedPage(t);
  const before = await stat(path);
  assert.equal((await next().status()).stale.length, 1);
  assert.equal((await stat(path)).atimeMs, before.atimeMs);
});
