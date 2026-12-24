import assert from "node:assert/strict";
import { test } from "node:test";
import { bucketArea } from "../deploy/cloudflare/bucket.ts";

/** Cloudflare with these buckets, which puts a new one in `made`. */
function cloudflare(buckets: Record<string, string>, made = "") {
  const calls: string[] = [];
  return {
    calls,
    wrangler: (_r2: string, _bucket: string, command: string, name: string, ...rest: string[]) => {
      calls.push([command, ...rest].join(" "));
      if (command === "create") {
        if (!made) throw new Error("not allowed");
        buckets[name] = made;
        return "Created bucket";
      }
      if (!buckets[name]) throw new Error("The specified bucket does not exist.");
      return `A notice\n${JSON.stringify({ name, location: buckets[name] })}`;
    },
  };
}

test("the server is asked for where the bucket is, not where it was wanted", () => {
  const there = cloudflare({ index: "WNAM" });
  assert.equal(bucketArea("index", "enam", there.wrangler), "wnam");
  assert.deepEqual(there.calls, ["info --json"]);

  const missing = cloudflare({}, "WEUR");
  assert.equal(bucketArea("index", "eeur", missing.wrangler), "weur");
  assert.deepEqual(missing.calls, ["info --json", "create --location eeur", "info --json"]);
});

test("a deploy stops when it cannot tell where the bucket is", () => {
  assert.throws(
    () => bucketArea("index", "enam", cloudflare({}).wrangler),
    /neither read nor made/,
  );
  assert.throws(
    () => bucketArea("index", "enam", cloudflare({ index: "(unknown)" }, "(unknown)").wrangler),
    /does not say where/,
  );
});
