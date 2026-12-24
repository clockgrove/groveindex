#!/usr/bin/env node
/** The `gidx` command. A Node that is too old is told so before anything else is loaded. */
import { tooOld } from "./node-version.ts";

const old = tooOld(process.versions.node);
if (old !== undefined) {
  process.stderr.write(`${old}\n`);
  process.exit(1);
}
void import("./cli.ts").then(async ({ main }) => {
  process.exitCode = await main(process.argv.slice(2));
});
