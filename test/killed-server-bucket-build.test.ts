import { test } from "node:test";
import { startConditionalS3 } from "./helpers/conditional-s3.ts";
import { bucketServer, killedAt, type Watch } from "./helpers/killed-server.ts";

// In a file of its own, as it takes minutes and the CI jobs share the tests out by file.
test("a server on a bucket killed in an index build or a removal recovers", {
  timeout: 600_000,
}, async (t) => {
  // A note makes four rows, so the two after these 62 reach the 256 that get a vector index.
  for (const before of [0, 62]) {
    const s3 = await startConditionalS3(t);
    const watch: Watch = (seen) => {
      s3.onPut(seen);
      return () => s3.onPut(undefined);
    };
    await killedAt(t, ...bucketServer(s3), watch, before);
  }
});
