import assert from "node:assert/strict";
import { it } from "node:test";
import { merging } from "../src/merged-reads.ts";

it("answers calls made during a read with one read begun after them", async () => {
  const reads: { calls: string[]; end: PromiseWithResolvers<void> }[] = [];
  let stored = "old";
  const read = merging<string, string>(async (calls) => {
    const seen = stored;
    const end = Promise.withResolvers<void>();
    reads.push({ calls, end });
    await end.promise;
    return calls.map((call) => `${call} ${seen}`);
  });
  const first = read("a");
  stored = "new";
  const later = [read("b"), read("c")];
  assert.deepEqual(
    reads.map(({ calls }) => calls),
    [["a"]],
  );
  reads[0]!.end.resolve();
  assert.equal(await first, "a old");
  assert.deepEqual(reads[1]!.calls, ["b", "c"]);
  reads[1]!.end.reject(new Error("unread"));
  for (const call of later) await assert.rejects(call, /unread/);
  const again = read("d");
  reads[2]!.end.resolve();
  assert.equal(await again, "d new");
});
