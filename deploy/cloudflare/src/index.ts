import { DurableObject } from "cloudflare:workers";
import { answered } from "./answer.ts";
import { known } from "./gate.ts";
import { Keeper, type Wanted } from "./keeper.ts";

type Env = Record<string, unknown> & {
  SERVER: DurableObjectNamespace<GroveIndexServer>;
  SERVER_SIZE?: ContainerStartupOptions["instance"];
  SERVER_LOCATION?: DurableObjectLocationHint;
  GROVEINDEX_CONFIG_JSON?: string;
};

const SETTING = /^(GROVEINDEX|AWS|CLOUDFLARE)_/;
const PORT = 7700;
/** How long a request waits for a server that is starting. */
const WAIT_MS = 30_000;

/** Runs the server in its Container, and passes it requests. */
export class GroveIndexServer extends DurableObject<Env> {
  readonly #container: Container;
  readonly #keeper: Keeper<ContainerStartupOptions>;
  /** The start whose server is known to take requests. */
  #up: number | undefined;
  /** Resolves once the server takes requests. All requests that wait share it. */
  #waiting: Promise<void> | undefined;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    if (!ctx.container) throw new Error("This Durable Object has no Container.");
    this.#container = ctx.container;
    this.#keeper = new Keeper({ container: ctx.container, storage: ctx.storage }, () =>
      this.#wanted(),
    );
    if (ctx.container.running) ctx.blockConcurrencyWhile(() => this.#keeper.hold());
  }

  override alarm(): Promise<void> {
    return this.#keeper.alarm();
  }

  /** Has the server started if it does not run, without a request for it. */
  wake(): Promise<void> {
    return this.#keeper.wake();
  }

  override async fetch(request: Request): Promise<Response> {
    if (!this.#container.running || this.#up !== this.#keeper.last?.at)
      await (this.#waiting ??= this.#wait().finally(() => {
        this.#waiting = undefined;
      }));
    try {
      return await this.#container
        .getTcpPort(PORT)
        .fetch(request.url.replace("https:", "http:"), request);
    } catch (error) {
      this.#up = undefined;
      throw error;
    }
  }

  async #wait(): Promise<void> {
    for (const until = Date.now() + WAIT_MS; Date.now() < until; ) {
      await this.#keeper.wake();
      if (this.#container.running) {
        const start = this.#keeper.last?.at;
        const answer = await this.#container
          .getTcpPort(PORT)
          .fetch("http://server/healthz")
          .catch(() => undefined);
        await answer?.body?.cancel();
        if (answer?.ok) {
          this.#up = start;
          return;
        }
      }
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    throw new Error("It did not start in time.");
  }

  async #wanted(): Promise<Wanted<ContainerStartupOptions>> {
    const { env } = this;
    const image = this.#container.images.server;
    const instance = env.SERVER_SIZE;
    const settings = Object.entries(env)
      .filter(
        (entry): entry is [string, string] =>
          SETTING.test(entry[0]) && typeof entry[1] === "string" && entry[1] !== "",
      )
      .sort(([a], [b]) => (a < b ? -1 : 1));
    const all = new TextEncoder().encode(JSON.stringify([image, instance, settings]));
    const digest = await crypto.subtle.digest("SHA-256", all);
    return {
      version: Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join(""),
      stopMs: Number(env.GROVEINDEX_STOP_TIMEOUT) || 20_000,
      options: (restarts) => ({
        image,
        instance,
        env: {
          ...Object.fromEntries(settings),
          GROVEINDEX_RESTARTS: String(restarts),
          GROVEINDEX_WANTED_REGION: env.SERVER_LOCATION ?? "",
        },
        // To R2 and hosted embedders.
        enableInternet: true,
      }),
    };
  }
}

const server = ({ SERVER, SERVER_LOCATION }: Env) =>
  SERVER.getByName("server", { locationHint: SERVER_LOCATION || undefined });

export default {
  scheduled: (_event, env) => server(env).wake(),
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
    return answered(() => server(env).fetch(request));
  },
} satisfies ExportedHandler<Env>;
