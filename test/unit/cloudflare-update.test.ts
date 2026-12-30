import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { registerHooks } from "node:module";
import { test, type TestContext } from "node:test";
import { documented } from "../../bench/container/host.ts";
import { createKey } from "../../src/keys.ts";

const TEMPLATE = new URL("../../deploy/cloudflare/src/index.ts", import.meta.url).href;
/** The app that docs/deploy.md puts the server into, and one that gives the server other values. */
const APP = new URL("./app.ts", import.meta.url).href;
const APP_WITH_ITS_OWN = new URL("./app-with-its-own.ts", import.meta.url).href;
const { code, extended, fragment } = await documented();
const apps = new Map([
  [APP, code],
  [APP_WITH_ITS_OWN, extended],
]);

registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "cloudflare:workers")
      return {
        url: "data:text/javascript,export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }",
        shortCircuit: true,
      };
    if (apps.has(specifier.split("?")[0]!)) return { url: specifier, shortCircuit: true };
    const found = next(specifier, context);
    // A Worker that begins anew has every module anew.
    const anew = /\?.*$/.exec(context.parentURL ?? "")?.[0];
    return anew && found.url.includes("/deploy/cloudflare/")
      ? { ...found, url: found.url + anew }
      : found;
  },
  load(url, context, next) {
    const source = apps.get(url.split("?")[0]!);
    return source
      ? { format: "module-typescript", source, shortCircuit: true }
      : next(url, context);
  },
});

const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const key = createKey({ scope: "read", label: "" });

/** A Worker and its Durable Objects as they are, on a Cloudflare of its own with its own clock. */
async function cloudflare(t: TestContext, main = TEMPLATE) {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1_000_000_000 });
  for (const method of ["log", "error"] as const) t.mock.method(console, method, () => {});
  t.mock.method(crypto.subtle, "digest", async (_: string, bytes: Uint8Array) => {
    const { buffer, byteOffset, length } = createHash("sha256").update(bytes).digest();
    return buffer.slice(byteOffset, byteOffset + length);
  });
  const begin = () => import(`${main}?${Math.random()}`);
  const { default: worker, GroveIndexServer, GroveIndexRouter } = await begin();
  const { groveIndex } = await import(new URL("server.ts", TEMPLATE).href);
  const objects = new Map<string, ReturnType<typeof object>>();
  const cf = {
    env: {
      GROVEINDEX_CONFIG_JSON: JSON.stringify({ keys: [key.entry] }),
      GROVEINDEX_A: "1",
      SERVER_SIZE: "standard-2",
      SERVER_LOCATION: "wnam",
      // A secret of the same name has replaced the empty one.
      GROVEINDEX_SETTINGS: JSON.stringify({ GROVEINDEX_A: "1", GROVEINDEX_SECRET: "" }),
      GROVEINDEX_SECRET: "old",
      GROVEINDEX_DEPLOY: { id: "1" },
    } as Record<string, unknown>,
    deployment: () => groveIndex(bindings()).deployment(),
    deployId: () => (cf.env.GROVEINDEX_DEPLOY as { id: string }).id,
    changes: 0,
    image: "one",
    cron: true,
    /** Images whose server never gets ready. */
    bad: new Set<string>(),
    /** The image whose server does not answer, and the method no slot can be reached for. */
    dead: "",
    unreachable: "",
    /** How often the router did something that others can see, and before which of them it is lost. */
    acts: 0,
    lostAt: Number.POSITIVE_INFINITY,
    object: (name: string) => objects.get(name)!,
    running: () => [...objects.values()].flatMap((o) => (o.container.on ? [o.container.on] : [])),
    /** A deploy begins every object anew. */
    deploy(change: { image?: string; env?: Record<string, unknown> }) {
      cf.image = change.image ?? cf.image;
      cf.env = { ...cf.env, ...change.env, GROVEINDEX_DEPLOY: { id: String(Math.random()) } };
      for (const [name, value] of Object.entries(cf.env))
        if (value === undefined) delete cf.env[name];
      for (const o of objects.values()) o.lose();
    },
    /** Asks through the same Worker each time, or through one that has just begun. */
    async ask(
      anew = false,
    ): Promise<{ status: number; image?: string; server?: { failedUpdate?: string } }> {
      const request = new Request("https://index.example/v1/indexes/default/status", {
        method: "POST",
        headers: { authorization: `Bearer ${key.secret}`, "content-length": "2" },
        body: "{}",
      });
      const { fetch } = anew ? (await begin()).default : worker;
      const response = await fetch(request, bindings());
      return { status: response.status, ...((await response.json()) as object) };
    },
    /** Any request to the Worker. */
    request: (path: string) =>
      worker.fetch(new Request(`https://app.example${path}`), bindings()) as Promise<Response>,
    async pass(ms: number, each?: () => Promise<void>) {
      for (const until = Date.now() + ms; Date.now() < until; ) {
        t.mock.timers.tick(SECOND);
        for (const o of [...objects.values()]) o.due();
        if (cf.cron && Date.now() % MINUTE === 0)
          void worker.scheduled({ cron: "* * * * *" }, bindings()).catch(() => {});
        for (let i = 0; i < 20; i++) await new Promise(setImmediate);
        await each?.();
      }
    },
  };
  const bindings = () => ({
    ...cf.env,
    GROVEINDEX_SERVER: namespace(GroveIndexServer),
    GROVEINDEX_ROUTER: namespace(GroveIndexRouter),
  });
  const namespace = (Class: new (ctx: unknown, env: unknown) => object) => ({
    idFromName: (name: string) => ({ equals: (id: { name: string }) => id.name === name }),
    getByName(name: string) {
      const o = objects.get(name) ?? object(name, Class);
      objects.set(name, o);
      return new Proxy(
        {},
        {
          get:
            (_, method) =>
            (...args: unknown[]) =>
              o.call(String(method), args),
        },
      );
    },
  });
  function object(name: string, Class: new (ctx: unknown, env: unknown) => object) {
    let made: Record<string, (...args: unknown[]) => unknown> | undefined;
    let alarm: number | null = null;
    const kept = new Map<string, unknown>();
    const container = fake(cf);
    const act = () => {
      if (name !== "router" || cf.acts++ !== cf.lostAt) return;
      made = undefined;
      throw new Error("The Durable Object was lost.");
    };
    const o = {
      container,
      kept,
      get alarm() {
        return alarm;
      },
      lose() {
        made = undefined;
      },
      due() {
        if (alarm === null || alarm > Date.now()) return;
        alarm = null;
        // Cloudflare runs an alarm that failed again.
        void o.call("alarm", []).catch(() => {
          alarm ??= Date.now() + 2 * SECOND;
        });
      },
      async call(method: string, args: unknown[]) {
        if (method === cf.unreachable) throw new Error("Network connection lost.");
        made ??= new Class(
          {
            blockConcurrencyWhile: (work: () => Promise<void>) => void work(),
            id: { name },
            ...(name !== "router" && { container }),
            storage: {
              getAlarm: async () => alarm,
              setAlarm: async (at: number) => {
                act();
                cf.changes++;
                alarm = at;
              },
              deleteAlarm: async () => {
                act();
                cf.changes++;
                alarm = null;
              },
              kv: {
                get: (key: string) => structuredClone(kept.get(key)),
                put: (key: string, value: unknown) => {
                  act();
                  cf.changes++;
                  kept.set(key, structuredClone(value));
                },
                delete: (key: string) => {
                  cf.changes++;
                  return kept.delete(key);
                },
              },
            },
          },
          { ...bindings(), GROVEINDEX_SERVER: seen(act) },
        ) as unknown as typeof made;
        return made![method]!(...args);
      },
    };
    return o;
  }
  /** The slots as an object sees them: each call of the router's counts as something it did. */
  const seen = (act: () => void) => ({
    ...namespace(GroveIndexServer),
    getByName: (name: string) => {
      const stub = namespace(GroveIndexServer).getByName(name) as Record<
        string,
        (...a: unknown[]) => Promise<unknown>
      >;
      return new Proxy(
        {},
        {
          get:
            (_, method) =>
            async (...args: unknown[]) => {
              act();
              return stub[String(method)]!(...args);
            },
        },
      );
    },
  });
  return cf;
}

interface On {
  image: string;
  size: unknown;
  env: Record<string, string>;
  since: number;
  version: string;
  /** Whether it was told to take the index over, or did so by itself. */
  told?: boolean;
  /** Whether it began beside a writer where the servers take over by themselves. */
  second?: boolean;
}

/** Whether a server writes the index: it was started to, or was told to while it followed. */
const writes = (on: On) => (!on.env.GROVEINDEX_FOLLOW && !on.second) || on.told === true;

/** A Container whose server answers after 3 s, and is ready after 20 s. */
function fake(cf: {
  changes: number;
  image: string;
  bad: Set<string>;
  dead: string;
  running: () => On[];
}) {
  let end = (_: Error) => {};
  let ended = Promise.resolve();
  const container = {
    on: undefined as On | undefined,
    get running() {
      return container.on !== undefined;
    },
    get images() {
      return { server: cf.image };
    },
    start(options: {
      image: string;
      instance: unknown;
      env: Record<string, string>;
      labels: { version: string };
    }) {
      cf.changes++;
      assert.equal(container.on, undefined, "two servers in one Container");
      container.on = {
        ...options,
        size: options.instance,
        version: options.labels.version,
        since: Date.now(),
        second: "GROVEINDEX_TAKE_OVER" in options.env && cf.running().some(writes),
      };
      const { promise, reject } = Promise.withResolvers<void>();
      promise.catch(() => {});
      [end, ended] = [reject, promise];
    },
    monitor: () => ended,
    inspect: async () =>
      container.on && { image: container.on.image, labels: { version: container.on.version } },
    setInactivityTimeout: async () => {},
    signal(signal: number) {
      if (signal !== 12) return container.stop();
      if (container.on) container.on.told = true;
    },
    destroy: async () => container.stop(),
    stop(code = 137) {
      container.on = undefined;
      end(new Error(`exit code ${code}`));
    },
    getTcpPort: () => ({
      async fetch(url: string) {
        const { on } = container;
        const age = on ? Date.now() - on.since : 0;
        if (!on || age < 3 * SECOND || on.image === cf.dead)
          throw new Error("The container is not listening");
        if (url.endsWith("/writez")) return new Response(null, { status: writes(on) ? 200 : 503 });
        if (url.endsWith("/readyz"))
          return new Response(null, {
            status: age < 20 * SECOND || cf.bad.has(on.image) ? 503 : 200,
          });
        return Response.json({ image: on.image, indexes: [] });
      },
    }),
  };
  return container;
}

test("deployment reads the target before, during and after an update without making changes", async (t) => {
  const cf = await cloudflare(t);
  const check = async (state: string) => {
    const before = cf.changes;
    assert.deepEqual(await cf.deployment(), { deploy: cf.deployId(), state });
    assert.equal(cf.changes, before, "no storage writes, alarm changes or starts");
  };
  await check("pending");
  assert.equal(cf.object("a"), undefined);
  await cf.pass(3 * MINUTE);
  await check("serving");

  // Only the calling Worker has advanced. Its objects still see the earlier deploy.
  cf.env = { ...cf.env, GROVEINDEX_DEPLOY: { id: "newer" } };
  await check("pending");

  cf.deploy({});
  await check("serving");
  await cf.pass(MINUTE);
  assert.equal(cf.object("b"), undefined);

  cf.bad.add("two");
  cf.deploy({ image: "two" });
  await check("pending");
  await cf.pass(2 * MINUTE);
  await check("updating");
  assert.equal((await cf.ask()).image, "one");
  cf.bad.clear();
  await cf.pass(MINUTE);
  await check("serving");
  assert.equal((await cf.ask()).image, "two");
});

for (const stops of [false, true]) {
  test(`deployment explains a failed update whose server ${stops ? "stops" : "keeps running"}`, async (t) => {
    const cf = await cloudflare(t);
    await cf.pass(3 * MINUTE);
    cf.bad.add("two");
    cf.deploy({ image: "two", env: { GROVEINDEX_SECRET: "private" } });
    await cf.pass(13 * MINUTE, async () => {
      const next = cf.object("b")?.container;
      if (stops && next?.running) next.stop(42);
    });
    const { server, image } = await cf.ask();
    assert.equal(image, "one");
    assert.ok(server?.failedUpdate);
    const failure = { deploy: cf.deployId(), state: "failed", at: server.failedUpdate };
    assert.deepEqual(await cf.deployment(), {
      ...failure,
      ...(stops ? { reason: "stopped", exitCode: 42 } : { reason: "running" }),
    });
    cf.object("router").lose();
    assert.deepEqual(await cf.deployment(), { ...failure, reason: "timeout" });
    cf.deploy({});
    assert.deepEqual(await cf.deployment(), { deploy: cf.deployId(), state: "pending" });
  });
}

test("a deploy starts the server without a request, and costs one Container", async (t) => {
  const cf = await cloudflare(t);
  // The first cron trigger makes the objects.
  await cf.pass(3 * MINUTE);
  assert.equal(cf.running().length, 1);
  assert.equal((await cf.ask()).image, "one");
  assert.equal(cf.object("b"), undefined, "nothing wakes the other slot");
  assert.equal(cf.object("router").alarm, null);
});

test("an update to another place for the index starts a server of its own, which follows nothing", async (t) => {
  const cf = await cloudflare(t);
  await cf.pass(3 * MINUTE);
  const at = (copy: string) => ({
    GROVEINDEX_COPY: copy,
    GROVEINDEX_SETTINGS: JSON.stringify({
      GROVEINDEX_A: "1",
      GROVEINDEX_SECRET: "",
      GROVEINDEX_COPY: copy,
    }),
  });
  cf.deploy({ env: at("s3://bucket/first") });
  await cf.pass(3 * MINUTE);
  assert.deepEqual(
    cf.running().map(({ env }) => env.GROVEINDEX_COPY),
    ["s3://bucket/first"],
  );

  // Another place: the new server never follows, and the old one writes its own until it stops.
  cf.deploy({ env: at("s3://bucket/second") });
  await cf.pass(3 * MINUTE, async () => {
    assert.equal((await cf.ask()).status, 200);
    for (const on of cf.running()) assert.equal(on.env.GROVEINDEX_FOLLOW, undefined);
  });
  assert.deepEqual(
    cf.running().map(({ env }) => env.GROVEINDEX_COPY),
    ["s3://bucket/second"],
  );

  // The same place and another image: the new server follows until it takes the index over.
  cf.deploy({ image: "two" });
  let followed = false;
  await cf.pass(3 * MINUTE, async () => {
    followed ||= cf.running().some((on) => on.env.GROVEINDEX_FOLLOW === "true");
    assert.ok(cf.running().filter(writes).length <= 1, "one server writes the index");
  });
  assert.ok(followed);
  assert.deepEqual(cf.running().map(writes), [true]);
});

test("a second server runs beside the first, gets what the first cannot answer, and serves once it writes", async (t) => {
  const cf = await cloudflare(t);
  const settings = { GROVEINDEX_A: "1", GROVEINDEX_SECRET: "", GROVEINDEX_TAKE_OVER: "true" };
  cf.deploy({
    env: { GROVEINDEX_TAKE_OVER: "true", GROVEINDEX_SETTINGS: JSON.stringify(settings) },
  });
  await cf.pass(3 * MINUTE);
  const [a, b] = ["a", "b"].map((name) => cf.object(name).container);
  assert.ok(writes(a!.on!) && !writes(b!.on!));
  assert.equal((cf.object("router").kept.get("route") as { serving: string }).serving, "a");

  // The first one is lost. No search waits for its new start.
  a!.stop();
  assert.equal((await cf.ask()).status, 200);
  assert.equal(a!.on, undefined);
  // The second one takes over. The first one starts again at once, as the second.
  b!.on!.told = true;
  await cf.pass(5 * SECOND);
  assert.ok(a!.on && !writes(a!.on));
  a!.stop(75);
  await cf.pass(3 * SECOND);
  assert.ok(a!.on);
  await cf.pass(2 * MINUTE);
  assert.equal((cf.object("router").kept.get("route") as { serving: string }).serving, "b");
  assert.equal((await cf.ask()).status, 200);

  // An update starts the new version in the place of the one that stands by, then both run it.
  cf.deploy({ image: "two" });
  await cf.pass(3 * MINUTE, async () => {
    assert.equal((await cf.ask()).status, 200);
    assert.ok(cf.running().length <= 2);
  });
  assert.deepEqual(
    cf.running().map(({ image }) => image),
    ["two", "two"],
  );
  assert.equal(cf.running().filter(writes).length, 1);
});

test("an update moves the requests once the new server is ready, wherever the router is lost", async (t) => {
  let steps = Number.POSITIVE_INFINITY;
  for (let lostAt = -1; lostAt < steps; lostAt++) {
    await t.test(`lost before step ${lostAt}`, async (t) => {
      const cf = await cloudflare(t);
      await cf.pass(3 * MINUTE);
      cf.deploy({ image: "two" });
      cf.acts = 0;
      if (lostAt >= 0) cf.lostAt = lostAt;
      const images: (string | undefined)[] = [];
      await cf.pass(5 * MINUTE, async () => {
        const { status, image } = await cf.ask();
        assert.equal(status, 200);
        if (images.at(-1) !== image) images.push(image);
        const { serving } = cf.object("router").kept.get("route") as { serving: string };
        assert.ok(cf.object(serving).container.on, "the slot that serves has a server");
        assert.ok(cf.running().filter(writes).length <= 1, "one server writes the index");
      });
      if (lostAt < 0) steps = cf.acts;
      assert.deepEqual(images, ["one", "two"]);
      assert.deepEqual(cf.running().map(writes), [true], "the new server took the index over");
      // Started again, it writes from the start.
      assert.equal(cf.object("b").kept.has("follows"), false);
      assert.deepEqual(
        cf.running().map(({ image }) => image),
        ["two"],
      );
      assert.equal(cf.object("a").alarm, null, "nothing wakes the old slot");
      assert.equal(cf.object("a").kept.size, 0, [...cf.object("a").kept.keys()].join());
      // And back again.
      cf.deploy({ image: "one" });
      await cf.pass(3 * MINUTE);
      assert.deepEqual(
        cf.running().map(({ image }) => image),
        ["one"],
      );
    });
  }
});

test("a Worker that has just begun finds the slot that serves, whichever it is", async (t) => {
  const cf = await cloudflare(t);
  await cf.pass(3 * MINUTE);
  let serving = "one";
  for (const next of ["two", "three", "four"]) {
    cf.bad.add(next);
    cf.deploy({ image: next });
    await cf.pass(MINUTE, async () => {
      const { status, image } = await cf.ask(true);
      assert.deepEqual([status, image], [200, serving]);
    });
    cf.bad.clear();
    await cf.pass(MINUTE);
    assert.equal((await cf.ask(true)).image, next);
    serving = next;
  }
});

test("a version that never gets ready changes nothing, and the status says so", async (t) => {
  const cf = await cloudflare(t);
  await cf.pass(3 * MINUTE);
  cf.bad.add("two");
  cf.deploy({
    image: "two",
    env: {
      GROVEINDEX_A: "2",
      GROVEINDEX_SECRET: "new",
      GROVEINDEX_SETTINGS: JSON.stringify({ GROVEINDEX_A: "2", GROVEINDEX_SECRET: "" }),
    },
  });
  await cf.pass(5 * MINUTE);
  assert.equal(cf.running().length, 2);
  // The old server also comes back as it was. Only its secrets are the ones in force.
  cf.object("a").container.stop();
  await cf.pass(10 * SECOND);
  const { image, env } = cf.object("a").container.on!;
  assert.deepEqual([image, env.GROVEINDEX_A, env.GROVEINDEX_SECRET], ["one", "1", "new"]);
  assert.ok(!JSON.stringify([...cf.object("a").kept, ...cf.object("b").kept]).match(/new|old/));

  await cf.pass(8 * MINUTE);
  assert.deepEqual(
    cf.running().map(({ image }) => image),
    ["one"],
  );
  const { status, image: serving, server } = await cf.ask();
  assert.deepEqual([status, serving], [200, "one"]);
  assert.match(server?.failedUpdate ?? "", /^\d{4}-/);
  await cf.pass(20 * MINUTE);
  assert.equal(cf.running().length, 1, "the same deploy is not tried again");

  // Another deploy of it is.
  cf.bad.clear();
  cf.deploy({});
  await cf.pass(3 * MINUTE);
  assert.deepEqual(
    cf.running().map(({ image }) => image),
    ["two"],
  );
  assert.equal((await cf.ask()).server, undefined);
});

test("an update needs no cron trigger, which Cloudflare can hold back after a deploy", async (t) => {
  const cf = await cloudflare(t);
  assert.equal((await Promise.all([cf.ask(), cf.pass(10 * SECOND)]))[0].status, 200);
  cf.cron = false;
  cf.deploy({ image: "two" });
  await cf.pass(3 * MINUTE);
  assert.deepEqual(
    cf.running().map(({ image }) => image),
    ["two"],
  );
});

test("a deploy during an update takes its place", async (t) => {
  const cf = await cloudflare(t);
  await cf.pass(3 * MINUTE);
  cf.bad.add("two");
  cf.deploy({ image: "two" });
  await cf.pass(2 * MINUTE);
  cf.deploy({ image: "three" });
  await cf.pass(3 * MINUTE);
  assert.deepEqual(
    cf.running().map(({ image }) => image),
    ["three"],
  );
});

test("a request that waits for the old server gets its answer from the new one", async (t) => {
  const cf = await cloudflare(t);
  await cf.pass(3 * MINUTE);
  cf.bad.add("two");
  cf.dead = "one";
  cf.deploy({ image: "two" });
  await cf.pass(90 * SECOND);
  const asked = cf.ask();
  await cf.pass(5 * SECOND);
  cf.bad.clear();
  const from = Date.now();
  let took = Number.POSITIVE_INFINITY;
  void asked.then(() => {
    took = Date.now() - from;
  });
  await cf.pass(40 * SECOND);
  assert.equal((await asked).image, "two");
  assert.ok(took <= 10 * SECOND, `${took} ms`);
});

test("a new server that can no longer be reached is given up too", async (t) => {
  const cf = await cloudflare(t);
  await cf.pass(3 * MINUTE);
  cf.bad.add("two");
  cf.deploy({ image: "two" });
  await cf.pass(2 * MINUTE);
  assert.equal(cf.running().length, 2);
  cf.unreachable = "run";
  await cf.pass(12 * MINUTE);
  assert.deepEqual(
    cf.running().map(({ image }) => image),
    ["one"],
  );
});

/** Settings and secrets as an app has them: the first in one value, and secrets of its own beside. */
const appEnv = {
  GROVEINDEX_A: undefined,
  GROVEINDEX_SECRET: undefined,
  SERVER_SIZE: undefined,
  SERVER_LOCATION: undefined,
  GROVEINDEX_SETTINGS: (fragment.vars as { GROVEINDEX_SETTINGS: object }).GROVEINDEX_SETTINGS,
  GROVEINDEX_API_KEY: key.secret,
  AWS_SECRET_ACCESS_KEY: "aws",
  AWS_REGION: "the app's own",
  CLOUDFLARE_API_TOKEN: "the app's own",
};

test("the app of docs/deploy.md runs the server in its own Worker and updates it without a gap", async (t) => {
  const cf = await cloudflare(t, APP);
  cf.deploy({ env: appEnv });
  await cf.pass(3 * MINUTE);
  const [{ env, size }] = cf.running() as [On];
  assert.equal(size, "standard-4");
  assert.equal(env.GROVEINDEX_COPY, "s3://my-index/index");
  assert.equal(env.GROVEINDEX_SAVED_IN_COPY, "true");
  assert.equal(env.GROVEINDEX_WANTED_REGION, "wnam");
  assert.equal(env.AWS_SECRET_ACCESS_KEY, "aws");
  for (const own of [
    "GROVEINDEX_API_KEY",
    "GROVEINDEX_SETTINGS",
    "AWS_REGION",
    "CLOUDFLARE_API_TOKEN",
  ])
    assert.equal(own in env, false, own);
  const kept = JSON.stringify([...cf.object("a").kept]);
  assert.ok(kept.includes("my-index") && !kept.includes("aws"), kept);

  // The app's other routes are its own, and without a key the server's are closed.
  assert.equal((await cf.request("/")).status, 404);
  assert.equal((await cf.request("/v1/capabilities")).status, 401);

  // A deploy of the app that changes nothing of the server leaves it alone.
  const { since } = cf.running()[0]!;
  cf.deploy({ env: { APP: "new" } });
  await cf.pass(2 * MINUTE);
  assert.equal(cf.running()[0]!.since, since);

  const images = new Set<string>();
  cf.deploy({ image: "two" });
  await cf.pass(3 * MINUTE, async () => {
    const answer = await cf.request("/search?words=red");
    assert.equal(answer.status, 200);
    images.add(((await answer.json()) as { image: string }).image);
  });
  assert.deepEqual([...images], ["one", "two"]);
  assert.equal(cf.running().length, 1);
  cf.object("b").container.stop();
  await cf.pass(10 * SECOND);
  assert.equal(cf.running()[0]?.image, "two", "it is started again");
});

test("an app gives the server values under other names than its own", async (t) => {
  const cf = await cloudflare(t, APP_WITH_ITS_OWN);
  const index = { INDEX_ACCESS_KEY_ID: "id", INDEX_SECRET_ACCESS_KEY: "index" };
  cf.deploy({ env: { ...appEnv, ...index, AWS_SESSION_TOKEN: "app", VERSION: { id: "1" } } });
  delete cf.env.GROVEINDEX_DEPLOY;
  await cf.pass(3 * MINUTE);
  assert.deepEqual(await cf.deployment(), { deploy: "1", state: "serving" });
  const [{ env }] = cf.running() as [On];
  assert.deepEqual([env.AWS_ACCESS_KEY_ID, env.AWS_SECRET_ACCESS_KEY], ["id", "index"]);
  assert.equal("AWS_SESSION_TOKEN" in env, false);
});
