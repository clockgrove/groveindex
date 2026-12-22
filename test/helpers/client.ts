import { GroveIndexClient, type GroveIndexClientOptions } from "../../src/client.ts";
import { DEFAULT_KEY_VARIABLE } from "../../src/wire.ts";

/** A client whose key is in an environment variable, as the CLI opens one. */
export const openClient = async ({
  keyVariable = DEFAULT_KEY_VARIABLE,
  ...o
}: Omit<GroveIndexClientOptions, "key"> & { keyVariable?: string }) =>
  new GroveIndexClient({ ...o, key: process.env[keyVariable] ?? "" });
