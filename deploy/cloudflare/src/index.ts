import { Container } from "@cloudflare/containers";
import { answered } from "./answer.ts";
import { known } from "./gate.ts";

type Env = Record<string, unknown> & {
  SERVER: DurableObjectNamespace<GroveIndexServer>;
  SLEEP_AFTER?: string;
  GROVEINDEX_CONFIG_JSON?: string;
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
  async fetch(request, env) {
    const authorization = request.headers.get("authorization");
    const holder = await known(authorization, env.GROVEINDEX_CONFIG_JSON ?? "");
    if (holder !== true)
      return Response.json(
        {
          error:
            holder === "expired"
              ? { code: "token_expired", message: "The token has expired." }
              : {
                  code: "unauthorized",
                  message: "The API key is missing or wrong.",
                  hint: "Send the key as `Authorization: Bearer <key>`.",
                },
        },
        { status: 401 },
      );
    return answered(await env.SERVER.getByName("server").fetch(request));
  },
} satisfies ExportedHandler<Env>;
