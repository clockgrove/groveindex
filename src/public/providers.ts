import { braveProvider } from "./brave.ts";
import { commonsProvider } from "./commons.ts";
import { openverseProvider } from "./openverse.ts";
import { pexelsProvider } from "./pexels.ts";
import { pixabayProvider } from "./pixabay.ts";
import type { PublicProvider } from "./provider.ts";
import { serpapiProvider } from "./serpapi.ts";
import { unsplashProvider } from "./unsplash.ts";

/** Every provider GroveIndex knows. Keyed and paid ones are called only when named. */
export function publicProviders(o: { env?: NodeJS.ProcessEnv } = {}): PublicProvider[] {
  const env = o.env === undefined ? {} : { env: o.env };
  return [
    openverseProvider(env),
    commonsProvider(env),
    unsplashProvider(env),
    pexelsProvider(env),
    pixabayProvider(env),
    braveProvider(env),
    serpapiProvider(env),
  ];
}
