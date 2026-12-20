import { commonsProvider } from "./commons.ts";
import { openverseProvider } from "./openverse.ts";
import type { PublicProvider } from "./provider.ts";

/** The providers GroveIndex searches: Openverse and Wikimedia Commons. */
export function publicProviders(o: { env?: NodeJS.ProcessEnv } = {}): PublicProvider[] {
  const env = o.env === undefined ? {} : { env: o.env };
  return [openverseProvider(env), commonsProvider(env)];
}
