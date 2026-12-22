import { Container } from "@cloudflare/containers";

type Env = Record<string, unknown> & {
  SERVER: DurableObjectNamespace<GroveIndexServer>;
  SLEEP_AFTER?: string;
};

const SETTING = /^(GROVEINDEX|AWS|CLOUDFLARE)_/;

export class GroveIndexServer extends Container<Env> {
  override defaultPort = 7700;
  // To R2 and hosted embedders.
  override enableInternet = true;

  constructor(state: DurableObjectState<object>, env: Env) {
    super(state, env);
    if (env.SLEEP_AFTER) this.sleepAfter = env.SLEEP_AFTER;
    this.envVars = Object.fromEntries(
      Object.entries(env).filter(
        (entry): entry is [string, string] =>
          SETTING.test(entry[0]) && typeof entry[1] === "string" && entry[1] !== "",
      ),
    );
  }
}

export default {
  fetch(request, env) {
    return env.SERVER.getByName("server").fetch(request);
  },
} satisfies ExportedHandler<Env>;
