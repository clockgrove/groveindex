import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { pdf } from "../helpers/documents.ts";

/** Converts the PDF on stdin four times at once, and exits `ms` later, while LiteParse reads it. */
const child = (ms: number) => `
  import { buffer } from "node:stream/consumers";
  import { convertFile } from ${JSON.stringify(import.meta.resolve("../../src/parser.ts"))};
  const pdf = new Uint8Array(await buffer(process.stdin));
  for (let i = 0; i < 4; i++) void convertFile(pdf);
  setTimeout(() => process.exit(0), ${ms});
`;

test("a process that exits while PDFs convert exits normally", () => {
  const line = Array.from({ length: 40 }, (_, n) => `line ${n} of a long report`).join(" ");
  const input = pdf(Array.from({ length: 60 }, (_, n) => `Page ${n} ${line}`));
  for (const ms of [1500, 2000]) {
    const { status, signal, stderr } = spawnSync(
      process.execPath,
      ["--input-type=module", "-e", child(ms)],
      { input, encoding: "utf8", timeout: 100_000 },
    );
    assert.deepEqual({ ms, status, signal, stderr }, { ms, status: 0, signal: null, stderr });
  }
});
