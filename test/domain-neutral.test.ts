import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";

const root = new URL("..", import.meta.url);
const word = (...parts: string[]) => parts.join("");
const banned = new RegExp(
  `\\b(${word("ga", "mes?")}|${word("ga", "ming")}|${word("spri", "tes?")}|${word("ken", "ney")})\\b|${word("ga", "me")}[- ]?(assets?|art|developers?|devs?)`,
  "i",
);
const roots = ["src/", "bench/", "docs/", "test/"];
const singles = ["README.md", "AGENTS.md", "CONTRIBUTING.md", "SECURITY.md"];
const textFile = /\.(ts|js|json|md|ya?ml|csv|txt)$/;

describe("domain-neutral vocabulary", () => {
  it("names no games, sprites or game assets in tracked text files", () => {
    const tracked = execFileSync("git", ["ls-files", "-z"], { cwd: root, encoding: "utf8" })
      .split("\0")
      .filter((f) => f && textFile.test(f))
      .filter((f) => singles.includes(f) || roots.some((r) => f.startsWith(r)));
    const found: string[] = [];
    for (const file of tracked) {
      let text: string;
      try {
        text = readFileSync(new URL(file, root), "utf8");
      } catch {
        continue;
      }
      if (text.startsWith("version https://git-lfs") || text.includes("\0")) continue;
      text.split("\n").forEach((line, i) => {
        if (banned.test(line)) found.push(`${file}:${i + 1}: ${line.trim().slice(0, 100)}`);
      });
    }
    assert.deepEqual(found, []);
  });
});
