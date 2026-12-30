import assert from "node:assert/strict";
import { it } from "node:test";
import { GroveIndexClient, GroveIndexError } from "../../src/client.ts";
import { packageVersion, VERSION_HEADER } from "../../src/version.ts";

const reply = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", [VERSION_HEADER]: packageVersion },
  });

const clientAnswering = (status: number, body: unknown) =>
  new GroveIndexClient({
    url: "http://groveindex.test",
    key: "key",
    retries: 0,
    fetch: async () => reply(status, body),
  });

it("reports a code the client does not know, with its message, hint and details", async () => {
  const code: GroveIndexError["code"] = "snapshot_expired";
  const details = { retryAfterMs: 250, at: "x" };
  const client = clientAnswering(409, {
    error: { code, message: "The snapshot is gone.", hint: "Read again.", details },
  });
  await assert.rejects(client.status(), (error) => {
    assert.ok(error instanceof GroveIndexError);
    assert.equal(error.code, code);
    assert.equal(error.message, "The snapshot is gone.");
    assert.equal(error.hint, "Read again.");
    assert.deepEqual(error.details, details);
    return true;
  });
});

it("answers remote_failed to a body that is not a GroveIndex error", async () => {
  await assert.rejects(clientAnswering(500, { error: "nope" }).status(), (error) => {
    assert.ok(error instanceof GroveIndexError);
    assert.equal(error.code, "remote_failed");
    return true;
  });
});
