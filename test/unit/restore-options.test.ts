import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "../../src/cli.ts";

for (const [flag, value] of [
  ["--backup-region", "us-east-1"],
  ["--backup-endpoint", "http://localhost:9000"],
  ["--backup-credential", "accessKeyId=ACCESS_KEY"],
] as const) {
  test(`server restore refuses ${flag}`, async () => {
    let stderr = "";
    const code = await main(
      ["restore", "latest", "--server", "http://127.0.0.1:1", flag, value, "--json"],
      {
        stdout: assert.fail,
        stderr: (text) => {
          stderr += text;
        },
      },
    );
    assert.equal(code, 1);
    const { error } = JSON.parse(stderr);
    assert.equal(error.code, "invalid_input");
    assert.equal(error.message, "The server knows its copy and its snapshots.");
    assert.equal(error.hint, "Leave out --copy and --backup.");
  });
}
