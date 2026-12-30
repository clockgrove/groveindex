import assert from "node:assert/strict";
import { test } from "node:test";
import { bucketArea } from "../../deploy/cloudflare/bucket.ts";
import { sizeProblem } from "../../deploy/cloudflare/size.ts";

/** Cloudflare with these buckets, which puts a new one in `made`. `api` is what its API says. */
function cloudflare(buckets: Record<string, string>, made = "", api?: string) {
  const calls: string[] = [];
  const wrangler = (
    _r2: string,
    _bucket: string,
    command: string,
    name: string,
    ...rest: string[]
  ) => {
    calls.push([command, ...rest].join(" "));
    if (command === "create") {
      if (!made) throw new Error("not allowed");
      buckets[name] = made;
      return "Created bucket";
    }
    if (!buckets[name]) throw new Error("The specified bucket does not exist.");
    return `A notice\n${JSON.stringify({ name, location: buckets[name] }, null, 2)}`;
  };
  return {
    calls,
    area: (wanted: string) =>
      bucketArea("index", wanted, wrangler as (...args: string[]) => string, async () => {
        calls.push("api");
        return api;
      }),
  };
}

test("the server is asked for where the bucket is, not where it was wanted", async () => {
  const there = cloudflare({ index: "WNAM" });
  assert.equal(await there.area("enam"), "wnam");
  assert.deepEqual(there.calls, ["info --json"]);

  const missing = cloudflare({}, "WEUR");
  assert.equal(await missing.area("eeur"), "weur");
  assert.deepEqual(missing.calls, ["info --json", "create --location eeur", "info --json"]);

  assert.equal(await cloudflare({ index: "(unknown)" }, "", "oc").area("enam"), "oc");
});

test("a deploy stops when it cannot tell where the bucket is", async () => {
  await assert.rejects(cloudflare({}).area("enam"), /neither read nor made/);
  await assert.rejects(cloudflare({ index: "(unknown)" }).area("enam"), /does not say where/);
});

test("a deploy stops for a size that would keep the server from starting", () => {
  const parts = { vcpu: 1, memoryMib: 6144, diskMb: 20_000 };
  for (const size of ["standard-2", parts]) assert.equal(sizeProblem(size), undefined);
  for (const size of [
    undefined,
    "",
    "standard2",
    { ...parts, vcpu: "1" },
    { vcpu: 1, memoryMib: 6144 },
    { ...parts, disk: 1 },
    { ...parts, diskMb: 20 },
  ])
    assert.match(sizeProblem(size) ?? "", /^SERVER_SIZE/);
});
