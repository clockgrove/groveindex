import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { Keeper, LOOK_MS } from "../../deploy/cloudflare/src/keeper.ts";

const MINUTE = 60_000;

/** A Durable Object with a Container, on a clock of its own. Its alarm runs when it is due, as Cloudflare runs it. */
function machine(t: TestContext) {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1_000_000 });
  for (const method of ["log", "error"] as const) t.mock.method(console, method, () => {});
  const m = {
    version: "a",
    /** The Container ends as soon as it starts. */
    broken: false,
    /** The Container does not end when it is asked to. */
    hung: false,
    /** Nothing says that the Container has ended. */
    unseen: false,
    alarm: null as number | null,
    /** The time and restart count of each start. */
    starts: [] as { at: number; restarts: number }[],
    signals: 0,
    timeouts: 0,
    end: (_error?: Error) => {},
    keeper: undefined as unknown as Keeper<{ restarts: number }>,
    /** Lets time pass, second by second. */
    async pass(ms: number) {
      for (const until = Date.now() + ms; Date.now() < until; ) {
        t.mock.timers.tick(1_000);
        if (m.alarm !== null && m.alarm <= Date.now()) {
          m.alarm = null;
          void m.keeper.alarm();
        }
        // Lets the promises settle.
        for (let i = 0; i < 50; i++) await Promise.resolve();
      }
    },
    /** The Durable Object loses its memory, as after a deploy. */
    async forget() {
      m.keeper = create();
      await m.keeper.hold();
    },
  };
  let last = Promise.resolve();
  let running: { version: string } | undefined;
  const kept = new Map<string, unknown>();
  const container = {
    get running() {
      return running !== undefined;
    },
    start(options: { restarts: number; labels: Record<string, string> }) {
      assert.equal(running, undefined, "two Containers at once");
      m.starts.push({ at: Date.now(), restarts: options.restarts });
      const { promise, resolve, reject } = Promise.withResolvers<void>();
      m.end = (error) => {
        running = undefined;
        if (m.unseen) return;
        if (error) reject(error);
        else resolve();
      };
      promise.catch(() => {});
      last = promise;
      running = { version: options.labels.version! };
      if (m.broken) m.end(new Error("exit code 1"));
    },
    monitor: () => last,
    signal() {
      m.signals++;
      if (!m.hung) m.end();
    },
    destroy: async () => m.end(),
    inspect: async () => running && { image: "image", labels: { version: running.version } },
    setInactivityTimeout: async () => {
      m.timeouts++;
    },
  };
  const create = () =>
    new Keeper<{ restarts: number }>(
      {
        container: container as never,
        storage: {
          getAlarm: async () => m.alarm,
          setAlarm: async (at) => {
            m.alarm = at;
          },
          deleteAlarm: async () => {
            m.alarm = null;
          },
          kv: {
            get: <T>(key: string) => kept.get(key) as T | undefined,
            put: (key, value) => void kept.set(key, value),
            delete: (key) => void kept.delete(key),
          },
        },
      },
      () => ({
        version: m.version,
        stopMs: 20_000,
        options: (restarts) => ({ restarts }),
      }),
    );
  m.keeper = create();
  return m;
}

test("one request starts the server, and it is then kept up without any", async (t) => {
  const m = machine(t);
  await m.pass(MINUTE);
  assert.equal(m.starts.length, 0);
  await Promise.all([m.keeper.wake(), m.keeper.wake()]);
  await m.pass(12 * 60 * MINUTE);
  assert.equal(m.starts.length, 1);
  assert.ok(m.timeouts >= 12 * 60 - 1, "each look sets the inactivity timeout");
  const alarm = m.alarm;
  await m.keeper.wake();
  assert.equal(m.alarm, alarm, "a request does not move the alarm of a running server");
  // Cloudflare gives up on an alarm that keeps failing.
  for (const again of [() => m.keeper.wake(), () => m.forget()]) {
    m.alarm = null;
    await again();
    assert.equal(m.alarm, Date.now() + LOOK_MS);
  }
});

test("a server that ends is started again within seconds, and counted", async (t) => {
  const m = machine(t);
  await m.keeper.wake();
  // Between two looks.
  await m.pass(5.5 * MINUTE);
  m.end(new Error("exit code 137"));
  await m.pass(2_000);
  assert.deepEqual(
    m.starts.map(({ restarts }) => restarts),
    [0, 1],
  );
  m.unseen = true;
  m.end();
  await m.pass(LOOK_MS + 1_000);
  assert.equal(m.starts.at(-1)?.restarts, 2);
});

test("a server that asks to be started again did not fail, however often it does", async (t) => {
  const m = machine(t);
  await m.keeper.wake();
  await m.pass(1_000);
  const ends = async (error: Error) => {
    const { length } = m.starts;
    m.end(error);
    await m.pass(2_000);
    return m.starts.length - length;
  };
  for (let i = 0; i < 4; i++) {
    const error = new Error("The container has ended.");
    assert.equal(
      await ends(i % 2 ? new Error("exit code 75") : Object.assign(error, { exitCode: 75 })),
      1,
    );
  }
  assert.equal(await ends(new Error("exit code 1, 75 lines were lost")), 0);
});

test("a server that fails at once is not started in a fast loop, whatever is asked of it", async (t) => {
  const m = machine(t);
  m.broken = true;
  await m.keeper.wake();
  for (let i = 0; i < 20 * 60; i++) {
    await m.keeper.wake();
    await m.pass(1_000);
  }
  const gaps = m.starts.slice(1).map(({ at }, i) => (at - m.starts[i]!.at) / 1000);
  assert.deepEqual(gaps.slice(0, 7), [2, 4, 8, 16, 32, 60, 60]);
  assert.ok(gaps.slice(5).every((gap) => gap === 60));
  // A version that repairs it does not wait, and its restarts are counted from nothing.
  Object.assign(m, { broken: false, version: "b" });
  await m.keeper.wake();
  await m.pass(1_000);
  const { length } = m.starts;
  assert.equal(m.starts.at(-1)?.restarts, 0);
  await m.pass(20 * MINUTE);
  assert.equal(m.starts.length, length, "it stays up once it can");
  // It has been up for long, so its next end is a first one again.
  m.broken = true;
  m.end(new Error("exit code 137"));
  await m.pass(30_000);
  const again = m.starts.slice(length).map(({ at }) => at / 1000);
  assert.deepEqual(
    again.slice(1).map((at, i) => at - again[i]!),
    [2, 4, 8],
  );
});

test("a deploy replaces the server, also one that does not stop, and is no restart", async (t) => {
  const m = machine(t);
  await m.keeper.wake();
  await m.pass(3 * MINUTE);
  await m.forget();
  await m.pass(3 * MINUTE);
  assert.equal(m.signals, 0, "the same version is left alone");
  for (const [version, hung] of [
    ["b", false],
    ["c", true],
  ] as const) {
    Object.assign(m, { version, hung });
    await m.forget();
    await m.pass(3 * MINUTE);
  }
  assert.equal(m.signals, 2);
  assert.deepEqual(
    m.starts.map(({ restarts }) => restarts),
    [0, 0, 0],
  );
});
