import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { named, trialVersions } from "../../scripts/trial-template.ts";

const digest = (letter: string) => `sha256:${letter.repeat(64)}`;
const image = (tag: string, letter: string) =>
  `ghcr.io/clockgrove/groveindex:${tag}@${digest(letter)}`;

test("a trial names only trial images in the template, and deletes only those", () => {
  const dockerfile = readFileSync(
    join(import.meta.dirname, "../../deploy/cloudflare/Dockerfile"),
    "utf8",
  );
  const [full, slim] = [image("trial-0123456789ab", "a"), image("trial-0123456789ab-slim", "b")];
  const edited = named(dockerfile, full!, slim!).split("\n");
  assert.deepEqual(edited.slice(1, 3), [`FROM ${full} AS full`, `FROM ${slim} AS slim`]);
  assert.equal(edited.length, dockerfile.split("\n").length);
  for (const [a, b] of [
    [image("1.0.0", "a"), slim],
    [image("latest", "a"), slim],
    [full, image("1.0.0-slim", "b")],
    [slim, full],
    ["ghcr.io/clockgrove/groveindex:trial-0123456789ab", slim],
  ])
    assert.throws(() => named(dockerfile, a!, b!), /Not a trial image/);

  assert.deepEqual(
    trialVersions([
      { id: 1, tags: ["trial-0123456789ab"] },
      { id: 2, tags: ["trial-0123456789ab-slim", "trial-ba9876543210-slim"] },
      { id: 3, tags: ["1.0.0", "trial-0123456789ab"] },
      { id: 4, tags: ["latest"] },
      { id: 5, tags: [] },
      { id: 6, tags: ["trial-and-more"] },
    ]),
    [1, 2],
  );
});
