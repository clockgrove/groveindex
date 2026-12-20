import { commonsProvider } from "./commons.ts";
import { openverseProvider } from "./openverse.ts";
import type { PublicProvider } from "./provider.ts";

/** Every provider GroveIndex knows: Openverse and Wikimedia Commons now; keyed and paid adapters join them, and are called only when named. */
export function publicProviders(o: { env?: NodeJS.ProcessEnv } = {}): PublicProvider[] {
  const env = o.env === undefined ? {} : { env: o.env };
  return [openverseProvider(env), commonsProvider(env)];
}
