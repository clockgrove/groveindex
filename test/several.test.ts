import assert from "node:assert/strict";
import { it } from "node:test";
import { roomFor } from "../src/several.ts";

it("lets in only what fits beside the rest, one that never fits alone, and makes room after a failure", async () => {
  const admitted = roomFor(10);
  const inside = new Set<string>();
  const seen: string[] = [];
  const start = (name: string, bytes: number) => {
    const end = Promise.withResolvers<void>();
    const done = admitted(async (admit) => {
      await admit(bytes);
      // Asked again, it takes no more room.
      await admit(bytes);
      inside.add(name);
      seen.push([...inside].toSorted().join("+"));
      await end.promise.finally(() => inside.delete(name));
    });
    return { end, done };
  };
  const settle = () => new Promise(setImmediate);
  const a = start("a", 6);
  const b = start("b", 4);
  const c = start("c", 5);
  const large = start("large", 50);
  await settle();
  assert.deepEqual(seen, ["a", "a+b"]);
  a.end.reject(new Error("unreadable"));
  await assert.rejects(a.done, /unreadable/);
  await settle();
  assert.deepEqual(seen.slice(2), ["b+c"]);
  b.end.resolve();
  c.end.resolve();
  await settle();
  assert.deepEqual(seen.slice(3), ["large"]);
  large.end.resolve();
  await Promise.all([b.done, c.done, large.done]);
});
