import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { Worker } from "node:worker_threads";
import { redactSecrets } from "../../src/index.ts";

const key = Uint8Array.of(1, 2, 3);
const token = "ghp_" + "aB3".repeat(12);
const rows: [string, string, string][] = [
  [
    "before\n",
    "-----BEGIN RSA PRIVATE KEY-----\r\nbody\r\n-----END RSA PRIVATE KEY-----",
    "\nafter",
  ],
  ["const privateKey = `", "-----BEGIN PRIVATE KEY-----\nMIIE…\n-----END PRIVATE KEY-----", "`;"],
  ["credential=postgres://app:", "Xy;9pass", "@db/x"],
  ["git push -u https://user:", "hunter2", "@github.com/o/r.git main"],
  ["`GITHUB_TOKEN=", token, "`"],
  ["<code>GITHUB_TOKEN=", token, "</code>"],
  ["The token: ", token, "."],
  ["token=", token, ";"],
  ["https://", token, "@github.com/o/r.git"],
  ["curl -u ", "sk_live_" + "abc1".repeat(6), ":"],
  ["https://[secret:0123456789]:", "hunter2", "@example.com"],
  ['password = "', "abc123 " + token + " def456", '"'],
  ["DB_PASSWORD=", "hunter2abc", ""],
  ["GITHUB_TOKEN=", "abc123def456", ""],
  ["OPENAI_API_KEY=", "abc123def456", ""],
  ["aws_secret_access_key = ", "ab12cd34", ""],
  ["dbPassword=", "hunter2abc", ""],
  ["[the file](https://x.com/a?token=", "abc123", ") for more"],
  ["(password=", "abc(123)", ")"],
  ["[token=", "abc123", "]"],
  ["{token=", "abc123", "}"],
  ["https://example.com/a?signature=", "abc123", "#section"],
  ["https://example.com/a?X-Amz-Signature=", "abc123", "#section"],
  ["https://example.com/a?X-Goog-Signature=", "abc123", "#section"],
  ["[link](https://example.com/?sig=", "abc123", ")"],
  ["(", "github_pat_" + "ab_1".repeat(15), ")"],
  ["use ", "npm_" + "ab1".repeat(12), "."],
  ["id ", "AKIA" + "AZ27".repeat(4), "!"],
  ["model ", "sk-ant-" + "a_".repeat(9) + "x9", "."],
  ["chat ", "xoxb-" + "ab_c".repeat(5), "."],
  ["payment ", "sk_live_" + "abc1".repeat(6), "!"],
  ["JWT ", "eyJabc.eyJdef.a_b-9", "."],
  ["https://user:", "hunter2", "@example.com/x"],
  ["Authorization: Bearer ", "abcdefghij0123456789", "\n"],
  ["Authorization: Bearer ", "abcdefghi", "\n"],
  ["Authorization: Basic ", "dXNlcjpwYXNz", "\n"],
  ['curl -u "user:', "hunter2", '" url'],
  ['password = "', "s3cr3t-value", '"'],
  ["api_key: ", "abc123def456", ","],
  ["'private key': '", "mixedCase", "'"],
  ["https://example.com/a?page=2&sig=", "abc%2Fdef=", "&page=3"],
  ["https://example.com/a?hmac=", "abcdef", "#section"],
  ["https://example.com/a?page=2&amp;sig=", "abc%2Fdef", "&amp;page=3"],
  [
    "",
    "-----BEGIN PGP PRIVATE KEY BLOCK-----\n\nlQOY\n=Ab12\n-----END PGP PRIVATE KEY BLOCK-----",
    "\n",
  ],
  ['password := "', "s3cr3t-value", '"'],
  ["'password' => '", "s3cr3t-value", "'"],
  ['if (password === "', "s3cr3t-value", '")'],
  ['const password: string = "', "s3cr3t-value", '"'],
  ['password: Optional[str] = "', "s3cr3t-value", '"'],
  ['{"password":"', 'ab1\\"cdefgh', '"}'],
  ["password = '", "it\\'s1secret", "'"],
  ['"{\\"password\\":\\"', "s3cr3t-value", '\\"}"'],
  ["postgres://app:", "P@ssw0rd1", "@db.example.com/x"],
  ["open('http://app:", "hunter2", "@0.0.0.0').then(() => mail('me@example.com'))"],
  ["curl -u 'me:", "correct horse 9", "' url"],
  ["", "ghp\\_" + "aB3".repeat(12), " in Markdown"],
  ["", "github\\_pat\\_" + "ab1\\_".repeat(15), ""],
  ["", "sk\\_live\\_" + "abc1".repeat(6), ""],
  ["api\\_key: ", "abc123def456", ""],
  ["access token: Bearer ", "abc123def456", ""],
];

test("root export counts occurrences and is listed in the library guide", () => {
  assert.deepEqual(redactSecrets(token + " " + token), { text: "[secret] [secret]", removed: 2 });
  assert.match(
    readFileSync(new URL("../../docs/library.md", import.meta.url), "utf8"),
    /\bredactSecrets\(/,
  );
});

test("secrets imports only node:crypto", () => {
  const source = readFileSync(new URL("../../src/secrets.ts", import.meta.url), "utf8");
  const rest = source.replace(/import\s*\{[^}]*\}\s*from\s*["']node:crypto["'];?/g, "");
  assert.doesNotMatch(rest, /\b(?:import|require|export\s*[*{])/);
});

test("known formats preserve the surrounding text", () => {
  for (const [before, value, after] of rows) {
    assert.deepEqual(redactSecrets(before + value + after), {
      text: before + "[secret]" + after,
      removed: 1,
    });
  }
});

test("keyed output hashes only the value and depends on the key", () => {
  for (const [before, value, after] of rows) {
    const hash = createHmac("sha256", key).update(value).digest("hex").slice(0, 10);
    assert.deepEqual(redactSecrets(before + value + after, { key }), {
      text: before + `[secret:${hash}]` + after,
      removed: 1,
    });
  }
  const first = redactSecrets(token, { key }).text;
  assert.equal(redactSecrets(token + " " + token, { key }).text, first + " " + first);
  assert.notEqual(redactSecrets(token, { key: Uint8Array.of(4) }).text, first);
});

test("unchanged text includes stand-ins and ordinary identifiers", () => {
  for (const text of [
    "password = ${DB_PASSWORD}",
    "token: <your token>",
    "api_key = process.env.KEY",
    "sha256:" + "abcd1234".repeat(8),
    "abcd1234".repeat(5),
    "The token economy grew.",
    "Universal basic income is a basic human right.",
    "Use a bearer key here.",
    "Use a bearer key.",
    "https://example.com/a?page=2",
    "git push -u https://github.com/o/r.git main",
    "password = simple",
    "sk-ant-" + "a".repeat(25),
    ...[
      "$",
      "<",
      "{",
      "[",
      "(",
      "%",
      "process.",
      "env.",
      "os.",
      "your-",
      "my-",
      "example-",
      "changeme-",
    ].map((prefix) => "secret=" + prefix + "abc123"),
    "passphrase=111111",
    "Password: Required",
    "password: Optional, see Settings",
    "No credential is needed: `GET /healthz`",
    "login(token: Token, password: string): void",
    "tokens.map(token => token.trim())",
    "if (token === next.token) return",
    "snake\\_case\\_name",
    "Bearer [secret]",
    "password=[secret:1234567890]",
  ])
    assert.deepEqual(redactSecrets(text), { text, removed: 0 });
});

test("second pass preserves every placeholder with and without a key", () => {
  for (const row of rows) {
    for (const options of [{}, { key }]) {
      const { text } = redactSecrets(row.join(""), options);
      assert.deepEqual(redactSecrets(text, options), { text, removed: 0 });
    }
  }
});

test("large prose is unchanged", { timeout: 10000 }, async (t) => {
  const worker = new Worker(
    `
    const { parentPort, workerData } = require("node:worker_threads");
    import(workerData).then(({ redactSecrets }) => {
      const text = "The token economy grew. The next page explains how. Universal basic income is a basic human right. Use a bearer key here. ".repeat(22000).slice(0, 1024 * 1024);
      const result = redactSecrets(text);
      const run = "eyJ-".repeat(256 * 1024);
      const repeated = redactSecrets(run);
      parentPort.postMessage([result.text === text, result.removed, repeated.text === run, repeated.removed]);
    });
  `,
    { eval: true, workerData: new URL("../../src/secrets.ts", import.meta.url).href },
  );
  t.after(async () => {
    await worker.terminate();
  });
  assert.deepEqual(await once(worker, "message"), [[true, 0, true, 0]]);
});
