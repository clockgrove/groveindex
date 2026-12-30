import assert from "node:assert/strict";
import { it } from "node:test";
import { loadRoute, rateLimitedFrom, ROUTE_NAMES } from "../../src/hosted/route.ts";
import { waitMs } from "../../src/hosted/routes/retry.ts";

it("local waits and reported delays agree before the retry cap", () => {
  for (const [raw, expected] of [
    [{ "retry-after": "0.125" }, 125],
    [{ "retry-after": "3", "retry-after-ms": "2250" }, 2250],
    [{ "retry-after": "3", "retry-after-ms": "invalid" }, 3000],
    [{ "retry-after-ms": "42000" }, 42000],
    [{ "retry-after": "-1" }, undefined],
    [{ "retry-after": "soon" }, undefined],
  ] as const) {
    const headers = new Headers(raw);
    assert.equal(waitMs(headers, 500), expected === undefined ? 500 : Math.min(expected, 30000));
    assert.equal(rateLimitedFrom({ status: 429, headers })?.details.retryAfterMs, expected);
  }
});

for (const name of [...ROUTE_NAMES, "cloudflare vendor", "submit", "poll"] as const) {
  const route =
    name === "submit" || name === "poll"
      ? "twelvelabs"
      : name === "cloudflare vendor"
        ? "cloudflare"
        : name;
  it(`${name} waits for seconds, HTTP dates and milliseconds before retrying`, async (t) => {
    const factory = await loadRoute(route);
    t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.UTC(2026, 0, 1) });
    // Advance through retry sleeps, leaving longer SDK request timeouts alone.
    const schedule = globalThis.setTimeout;
    t.mock.method(
      globalThis,
      "setTimeout",
      (fn: (...args: unknown[]) => void, ms: number, ...args: unknown[]) => {
        const timer = schedule(fn, ms, ...args);
        if (ms <= 30_000) queueMicrotask(() => t.mock.timers.tick(ms));
        return timer;
      },
    );
    const calls: number[] = [];
    let headers: Record<string, string> = {};
    const limited = () => {
      calls.push(Date.now());
      return { "content-type": "application/json", ...headers };
    };
    let status = 429;
    const fetcher = async () =>
      Response.json(
        { error: { code: status, message: "slow down" } },
        { status, headers: limited() },
      );
    if (route === "twelvelabs") t.mock.method(globalThis, "fetch", fetcher);
    const client = factory({
      key: "test",
      vendor: route === "twelvelabs" ? "twelvelabs" : name === "cloudflare" ? "qwen" : "openai",
      model:
        route === "twelvelabs"
          ? "marengo3.5"
          : name === "cloudflare"
            ? "qwen3-embedding-0.6b"
            : route === "bedrock"
              ? "amazon.nova-2-multimodal-embeddings-v1:0"
              : "text-embedding-3-large",
      dimension: route === "twelvelabs" ? 512 : 1024,
      baseUrl: "https://example.invalid",
      retention: "provider-terms",
      fetch: fetcher,
      cloudflare: { accountId: "account", gatewayId: "gateway" },
      region: "eu-west-1",
      provider: "openai",
      requestHandler: {
        async handle() {
          return {
            response: {
              statusCode: 429,
              headers: { ...limited(), "x-amzn-errortype": "ThrottlingException" },
              body: new TextEncoder().encode("{}"),
            },
          };
        },
      },
    });
    for (const [form, delay] of [
      ["seconds", 7000],
      ["date", 7000],
      ["seconds", 60000],
      ["date", 60000],
      ["milliseconds", 60000],
      ["milliseconds", 7250],
    ] as const) {
      calls.length = 0;
      const start = Date.now();
      headers =
        form === "seconds"
          ? { "retry-after": String(delay / 1000) }
          : form === "date"
            ? { "retry-after": new Date(start + delay).toUTCString() }
            : { "retry-after-ms": String(delay) };
      const wait = Math.min(delay, 30000);
      const secondWait = form === "date" ? delay - wait : wait;
      const remaining = form === "date" ? 0 : delay;
      const result =
        name === "submit"
          ? client.jobs!.submit("video", new Uint8Array([1]))
          : name === "poll"
            ? client.jobs!.poll("job")
            : client.embed("text", ["a"]);
      await assert.rejects(result, (err: unknown) => {
        assert.equal(rateLimitedFrom(err)?.details.retryAfterMs, remaining, String(err));
        return true;
      });
      assert.deepEqual(
        calls.map((at) => at - start),
        [0, wait, wait + secondWait],
        `${form} (${delay} ms)`,
      );
    }
    if (route === "openai" || route === "gateway") {
      calls.length = 0;
      status = 503;
      headers = {};
      const start = Date.now();
      await assert.rejects(client.embed("text", ["a"]));
      assert.deepEqual(
        calls.map((at) => at - start),
        [0, 2000, 6000],
        "SDK backoff",
      );
    }
  });
}
