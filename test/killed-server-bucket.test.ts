import { test } from "node:test";
import { startConditionalS3 } from "./helpers/conditional-s3.ts";
import { bucketServer, killedAgainAndAgain } from "./helpers/killed-server.ts";

// In a file of its own, as it takes minutes and the CI jobs share the tests out by file.
test("a killed server on a bucket loses nothing it answered", { timeout: 1_200_000 }, async (t) => {
  const [flags, env] = bucketServer(await startConditionalS3(t));
  await killedAgainAndAgain(t, 4, [0, 5_000], flags, env);
});
