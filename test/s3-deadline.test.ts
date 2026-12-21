import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { openBlobSource } from "../src/blob-source.ts";
import { withDeadline } from "../src/deadline.ts";

for (const stage of ["request", "body"]) {
  test(`aborting a blob read disconnects the S3 ${stage}`, { timeout: 5000 }, async (t) => {
    const received = Promise.withResolvers<string>();
    const disconnected = Promise.withResolvers<void>();
    const upstream = createServer((req, res) => {
      res.once("close", () => disconnected.resolve());
      if (stage === "body") res.write("partial");
      received.resolve(req.url ?? "");
    });
    upstream.listen(0, "127.0.0.1");
    await once(upstream, "listening");
    t.after(() => {
      upstream.closeAllConnections();
      return upstream[Symbol.asyncDispose]();
    });
    const address = upstream.address();
    assert.ok(address && typeof address !== "string");
    const blobs = await openBlobSource({
      uri: "s3://bucket/media",
      options: { endpoint: `http://127.0.0.1:${address.port}`, region: "us-east-1" },
      credentialsEnv: { accessKeyId: "ID", secretAccessKey: "SECRET" },
      env: { ID: "test", SECRET: "test" },
    });
    const hash = "a".repeat(64);
    const controller = new AbortController();
    const read = withDeadline({ signal: controller.signal }, () => blobs.read(hash));
    assert.equal((await received.promise).split("?")[0], `/bucket/media/sha256/${hash}`);
    // Give the SDK time to hand the open response to GroveStore.
    if (stage === "body") await delay(100);
    controller.abort();
    await assert.rejects(read, { code: "deadline_exceeded" });
    await disconnected.promise;
  });
}
