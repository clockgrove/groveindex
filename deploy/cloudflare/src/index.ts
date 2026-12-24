import { DurableObject } from "cloudflare:workers";
import { answered, repeated, STARTING } from "./answer.ts";
import { known } from "./gate.ts";
import { Keeper } from "./keeper.ts";
import { deployed, type Plan, placeOf, plannedValues } from "./plan.ts";
import { type Deployed, type Failed, type Server, type Slot, Switch } from "./switch.ts";

type Env = Record<string, unknown> & {
  SERVER: DurableObjectNamespace<GroveIndexServer>;
  ROUTER: DurableObjectNamespace<Router>;
  DEPLOY: WorkerVersionMetadata;
  SERVER_LOCATION?: DurableObjectLocationHint;
  GROVEINDEX_CONFIG_JSON?: string;
};

const PORT = 7700;
/** Tells a server that follows the index to take it over. */
const SIGUSR2 = 12;
/** How long a request waits for a server that is starting. */
const WAIT_MS = 30_000;
/** Names the slot that serves, on an answer that came through the other one. */
const SERVING = "x-groveindex-serving";

const near = ({ SERVER_LOCATION }: Env) => ({ locationHint: SERVER_LOCATION || undefined });
const slot = (env: Env, name: Slot) => env.SERVER.getByName(name, near(env));
const router = (env: Env) => env.ROUTER.getByName("router", near(env));

/** Decides which slot serves. Requests go to the slot itself, not through here. */
export class Router extends DurableObject<Env> {
  readonly #switch: Switch;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.#switch = new Switch(ctx.storage, (name) => slot(env, name));
  }

  override alarm(): Promise<void> {
    return this.#switch.look();
  }

  look(): Promise<void> {
    return this.#switch.look();
  }

  serving(): Promise<Slot> {
    return this.#switch.serving();
  }
}

/** One of the two slots: runs a server in its Container, and passes it requests. */
export class GroveIndexServer extends DurableObject<Env> implements Server {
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
    this.#keeper = new Keeper({ container: ctx.container, storage: ctx.storage }, () => {
      const plan = this.#plan;
      return (
        plan && {
          version: plan.version,
          stopMs: Number(plan.settings.GROVEINDEX_STOP_TIMEOUT) || 20_000,
          options: (restarts) => ({
            image: plan.image,
            instance: plan.size as ContainerStartupOptions["instance"],
            env: {
              ...plannedValues(plan, env),
              ...(ctx.storage.kv.get("follows") ? { GROVEINDEX_FOLLOW: "true" } : {}),
              GROVEINDEX_RESTARTS: String(restarts),
              GROVEINDEX_WANTED_REGION: env.SERVER_LOCATION ?? "",
            },
            // To R2 and hosted embedders.
            enableInternet: true,
          }),
        }
      );
    });
    if (ctx.container.running) ctx.blockConcurrencyWhile(() => this.#keeper.hold());
  }

  /** What this slot runs. Without a plan it runs nothing. */
  get #plan(): Plan | undefined {
    return this.ctx.storage.kv.get<Plan>("plan");
  }

  override alarm(): Promise<void> {
    return this.#keeper.alarm();
  }

  async place(): Promise<string | undefined> {
    return this.#plan && placeOf(this.#plan);
  }

  async run(beside?: string): Promise<string> {
    const plan = await deployed(this.env, this.#container.images.server!);
    if (this.#plan?.version === plan.version) await this.#keeper.wake();
    else {
      this.ctx.storage.kv.delete("serves");
      // Beside a server that serves the same index, the new one follows it until `write`.
      if (beside === placeOf(plan)) this.ctx.storage.kv.put("follows", true);
      else this.ctx.storage.kv.delete("follows");
      this.ctx.storage.kv.put("plan", plan);
      await this.ctx.storage.setAlarm(Date.now());
    }
    return plan.version;
  }

  async keep(failed?: Failed): Promise<Deployed> {
    const { kv } = this.ctx.storage;
    if (kv.get("failed") !== failed?.at) kv.put("failed", failed?.at);
    if (this.#plan) await this.#keeper.wake();
    else await this.run();
    const { version } = await deployed(this.env, this.#container.images.server!);
    return { version, deploy: this.env.DEPLOY.id };
  }

  async ready(version: string): Promise<boolean> {
    if (!this.#container.running || this.#keeper.last?.version !== version) return false;
    return this.#ok("/readyz");
  }

  async write(): Promise<boolean> {
    const { kv } = this.ctx.storage;
    if (!kv.get("follows")) return true;
    // A server that is still starting is told at the next look.
    if (!this.#container.running || !(await this.#ok("/healthz"))) return false;
    if (await this.#ok("/writez")) {
      kv.delete("follows");
      return true;
    }
    this.#container.signal(SIGUSR2);
    return false;
  }

  async retire(): Promise<boolean> {
    for (const kept of ["plan", "serves", "failed", "follows"]) this.ctx.storage.kv.delete(kept);
    return this.#keeper.retire();
  }

  override async fetch(request: Request): Promise<Response> {
    const { kv } = this.ctx.storage;
    // Having a plan is not enough: during an update, the slot that is getting ready has one too. And
    // the router's answer can be from before this slot was stopped, so it is asked again.
    while (!this.#plan || !kv.get("serves")) {
      const serving = await router(this.env).serving();
      if (!this.env.SERVER.idFromName(serving).equals(this.ctx.id)) {
        const answer = await slot(this.env, serving).fetch(request);
        const told = new Response(answer.body, answer);
        told.headers.set(SERVING, serving);
        return told;
      }
      if (this.#plan) kv.put("serves", true);
    }
    if (!this.#container.running || this.#up !== this.#keeper.last?.at)
      await (this.#waiting ??= this.#wait().finally(() => {
        this.#waiting = undefined;
      }));
    try {
      const answer = await this.#container
        .getTcpPort(PORT)
        .fetch(request.url.replace("https:", "http:"), request);
      return await this.#withFailure(request, answer);
    } catch (error) {
      this.#up = undefined;
      throw error;
    }
  }

  /** The server that goes on after a failed update cannot know of it, so its status is told here. */
  async #withFailure(request: Request, answer: Response): Promise<Response> {
    const failedUpdate = this.ctx.storage.kv.get<string>("failed");
    if (!failedUpdate || !answer.ok || !new URL(request.url).pathname.endsWith("/status"))
      return answer;
    const status = (await answer.json()) as { server?: object };
    const headers = new Headers(answer.headers);
    for (const name of ["content-length", "content-encoding"]) headers.delete(name);
    return Response.json({ ...status, server: { ...status.server, failedUpdate } }, { headers });
  }

  async #ok(path: string): Promise<boolean> {
    const answer = await this.#container
      .getTcpPort(PORT)
      .fetch(`http://server${path}`, { signal: AbortSignal.timeout(5_000) })
      .catch(() => undefined);
    await answer?.body?.cancel();
    return answer?.ok ?? false;
  }

  async #wait(): Promise<void> {
    for (const until = Date.now() + WAIT_MS; Date.now() < until; ) {
      if (!this.#plan) throw new Error("The other server took over.");
      await this.#keeper.wake();
      if (this.#container.running) {
        const start = this.#keeper.last?.at;
        if (await this.#ok("/healthz")) {
          this.#up = start;
          return;
        }
      }
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    throw new Error(STARTING);
  }
}

/** The slot that served when it was last asked. The other one passes a request on, and names the right one. */
let serving: Slot = "a";

async function ask(request: Request, env: Env): Promise<Response> {
  const answer = await slot(env, serving).fetch(request);
  const now = answer.headers.get(SERVING);
  if (!now) return answer;
  serving = now as Slot;
  const plain = new Response(answer.body, answer);
  plain.headers.delete(SERVING);
  return plain;
}

export default {
  scheduled: (_event, env) => router(env).look(),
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
    return answered(() => repeated(request, (request) => ask(request, env)));
  },
} satisfies ExportedHandler<Env>;
