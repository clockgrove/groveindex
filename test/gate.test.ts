import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import { withDeadline } from "../src/deadline.ts";
import { asSave, gate } from "../src/gate.ts";

/** A gate whose runs end by hand, and the names of those that began. */
function held(all: number) {
  const enter = gate(all);
  const began: string[] = [];
  const ends = new Map<string, PromiseWithResolvers<void>>();
  const run = (name: string, threads = all) => {
    const end = Promise.withResolvers<void>();
    ends.set(name, end);
    return enter(threads, () => {
      began.push(name);
      return end.promise;
    });
  };
  const end = async (name: string) => {
    ends.get(name)!.resolve();
    await tick();
  };
  return { began, run, end, fail: (name: string) => ends.get(name)!.reject(new Error(name)) };
}

test("saves go first, one between two others, and the search that began first before the rest", async () => {
  const { began, run, end } = held(1);
  const runs = [run("running")];
  const older = withDeadline({}, async () => {
    await tick();
    await tick();
    return run("older");
  });
  runs.push(
    withDeadline({}, () => run("newer")),
    asSave(() => run("save 1")),
    asSave(() => run("save 2")),
    older,
  );
  await tick();
  await tick();
  await tick();
  for (const name of ["running", "save 1", "older", "save 2", "newer"]) {
    assert.equal(began.at(-1), name);
    await end(name);
  }
  await Promise.all(runs);
});

test("a run takes a slot for each of its threads, and none smaller passes one that waits", async () => {
  const { began, run, end } = held(4);
  const runs = [run("two", 2), run("all", 24), run("one", 1)];
  await tick();
  assert.deepEqual(began, ["two"]);
  await end("two");
  assert.deepEqual(began, ["two", "all"]);
  await end("all");
  assert.deepEqual(began, ["two", "all", "one"]);
  await end("one");
  await Promise.all(runs);
});

test("a run that fails, and one whose caller leaves, give their slots back once", async () => {
  const { began, run, end, fail } = held(1);
  const [stop, leave] = [new AbortController(), new AbortController()];
  const failed = assert.rejects(run("failed"), /failed/);
  const stuck = assert.rejects(withDeadline({ signal: stop.signal }, () => run("stuck")));
  const gone = assert.rejects(withDeadline({ signal: leave.signal }, () => run("gone")));
  const runs = [run("next"), run("last")];
  await tick();
  leave.abort();
  await gone;
  fail("failed");
  await failed;
  await tick();
  assert.deepEqual(began, ["failed", "stuck"]);
  stop.abort();
  await stuck;
  await tick();
  assert.deepEqual(began, ["failed", "stuck", "next"]);
  await end("stuck");
  assert.deepEqual(began, ["failed", "stuck", "next"], "its slot came back when its caller left");
  await end("next");
  await end("last");
  await Promise.all(runs);
});
