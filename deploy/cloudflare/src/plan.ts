/** What a slot runs: one deploy's image, size and settings, without its secrets. */
export interface Plan {
  /** Names the image, size, settings and secrets. */
  version: string;
  image: string;
  size: unknown;
  settings: Record<string, string>;
}

type Env = object;

/** What this Worker writes itself, and the key of a caller in it. */
const NOT_SERVERS = new Set(["GROVEINDEX_SETTINGS", "GROVEINDEX_API_KEY"]);

/** The names of the values that the server reads. */
const SERVERS =
  /^(GROVEINDEX_.+|AWS_(ACCESS_KEY_ID|SECRET_ACCESS_KEY|SESSION_TOKEN)|CLOUDFLARE_(ACCOUNT|GATEWAY)_ID)$/;

/** The values the server gets. */
export function values(env: Env): [string, string][] {
  return Object.entries(env)
    .filter(
      ([name, value]) =>
        SERVERS.test(name) &&
        !NOT_SERVERS.has(name) &&
        ["string", "number", "boolean"].includes(typeof value) &&
        value !== "",
    )
    .map(([name, value]): [string, string] => [name, String(value)])
    .sort(([a], [b]) => (a < b ? -1 : 1));
}

/** The settings that are written in wrangler.jsonc, of which a Durable Object may keep a copy. */
function written(env: Env): Record<string, unknown> {
  const { GROVEINDEX_SETTINGS: settings = {} } = env as { GROVEINDEX_SETTINGS?: unknown };
  return typeof settings === "string"
    ? JSON.parse(settings || "{}")
    : (settings as Record<string, unknown>);
}

/** The Worker's values, and with them the settings that only `GROVEINDEX_SETTINGS` holds. */
export const withSettings = (env: Env): Record<string, unknown> => ({ ...written(env), ...env });

/** Any value that is not as it is written counts as a secret, also one that a secret has replaced. */
function open(env: Env): (entry: [string, string]) => boolean {
  const settings = written(env);
  return ([name, value]) => name in settings && String(settings[name]) === value;
}

/** What the deploy that is in force would run. */
export async function deployed(env: Env, image: string): Promise<Plan> {
  const given = withSettings(env);
  const all = values(given);
  const size = given.SERVER_SIZE;
  const bytes = new TextEncoder().encode(JSON.stringify([image, size, all]));
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return {
    version: Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join(""),
    image,
    size,
    settings: Object.fromEntries(all.filter(open(env))),
  };
}

/** Where a plan's server keeps its index: the copy in the bucket, and the bucket's endpoint. */
export const placeOf = ({ settings }: Plan): string =>
  `${settings.GROVEINDEX_COPY ?? ""} ${settings.GROVEINDEX_COPY_ENDPOINT ?? ""}`;

/** The plan's own settings, and the secrets as they are now: a plan does not keep them. */
export function plannedValues(plan: Plan, env: Env): Record<string, string> {
  const isOpen = open(env);
  const secrets = values(withSettings(env)).filter((entry) => !isOpen(entry));
  return { ...Object.fromEntries(secrets), ...plan.settings };
}
