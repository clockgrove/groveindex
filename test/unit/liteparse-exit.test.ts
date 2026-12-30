import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { pdf } from "../helpers/documents.ts";

/** Converts the PDF on stdin four times at once, exiting as workers start parsing. */
const child = (workers: number) => `
  import { buffer } from "node:stream/consumers";
  import { convertFile } from ${JSON.stringify(import.meta.resolve("../../src/parser.ts"))};
  const pdf = new Uint8Array(await buffer(process.stdin));
  const started = new BroadcastChannel("liteparse-start");
  started.unref();
  process.exitCode = 1; // Only a parse notification can make the child succeed.
  const parsing = new Set();
  started.onmessage = ({ data }) => {
    parsing.add(data);
    if (parsing.size === ${workers}) process.exit(0);
  };
  for (let i = 0; i < 4; i++) void convertFile(pdf);
`;

test("a process that exits while PDFs convert exits normally", () => {
  const line = Array.from({ length: 40 }, (_, n) => `line ${n} of a long report`).join(" ");
  const input = pdf(Array.from({ length: 60 }, (_, n) => `Page ${n} ${line}`));
  for (const workers of [1, 4]) {
    const { status, signal, stderr } = spawnSync(
      process.execPath,
      [
        "--import",
        import.meta.resolve("../helpers/liteparse-start.ts"),
        "--input-type=module",
        "-e",
        child(workers),
      ],
      { input, encoding: "utf8", timeout: 100_000 },
    );
    assert.deepEqual(
      { workers, status, signal, stderr },
      { workers, status: 0, signal: null, stderr },
    );
  }
});
