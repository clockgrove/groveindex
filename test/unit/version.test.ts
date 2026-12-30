import assert from "node:assert/strict";
import { it } from "node:test";
import { compatible } from "../../src/version.ts";

it("matches minors before 1.0 and majors from 1.0 on", () => {
  assert.equal(compatible("0.5.0", "0.5.3"), true);
  assert.equal(compatible("0.5.0", "0.6.0"), false);
  assert.equal(compatible("0.9.0", "1.0.0"), false);
  assert.equal(compatible("1.0.0", "1.1.0"), true);
  assert.equal(compatible("1.0.0", "1.7.2"), true);
  assert.equal(compatible("1.3.0", "1.0.0"), true);
  assert.equal(compatible("1.9.0", "2.0.0"), false);
  assert.equal(compatible("2.0.0", "2.4.1"), true);
  assert.equal(compatible("1.0.0", "unknown"), false);
});
