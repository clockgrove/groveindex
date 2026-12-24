/** What a slot runs: one deploy's image, size and settings, without its secrets. */
export interface Plan {
  /** Names the image, size, settings and secrets. */
  version: string;
  image: string;
  size: unknown;
  settings: Record<string, string>;
}

type Env = Record<string, unknown>;

/** The values the server gets. */
function values(env: Env): [string, string][] {
  return Object.entries(env)
    .filter(
      (entry): entry is [string, string] =>
        /^(GROVEINDEX|AWS|CLOUDFLARE)_/.test(entry[0]) &&
        typeof entry[1] === "string" &&
        entry[1] !== "",
    )
    .sort(([a], [b]) => (a < b ? -1 : 1));
}

/** The names under `vars` in wrangler.jsonc, which the deploy lists. Any other value counts as a secret. */
function open(env: Env): Set<string> {
  return new Set(String(env.OPEN_SETTINGS ?? "").split(","));
}

/** What the deploy that is in force would run. */
export async function deployed(env: Env, image: string): Promise<Plan> {
  const all = values(env);
  const size = env.SERVER_SIZE;
  const bytes = new TextEncoder().encode(JSON.stringify([image, size, all]));
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  const names = open(env);
  return {
    version: Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join(""),
    image,
    size,
    settings: Object.fromEntries(all.filter(([name]) => names.has(name))),
  };
}

/** The plan's own settings, and the secrets as they are now: a plan does not keep them. */
export function plannedValues(plan: Plan, env: Env): Record<string, string> {
  const names = open(env);
  const secrets = values(env).filter(([name]) => !names.has(name));
  return { ...Object.fromEntries(secrets), ...plan.settings };
}
