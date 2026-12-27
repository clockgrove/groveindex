import { DurableObject } from "cloudflare:workers";
import { answered, repeated, STARTING } from "./answer.ts";
import { known } from "./gate.ts";
import { Keeper } from "./keeper.ts";
import { deployed, type Plan, placeOf, plannedValues, withSettings } from "./plan.ts";
import {
  type Deployed,
  type Deployment,
  type Failed,
  type NotReady,
  type Server,
  type Slot,
  Switch,
} from "./switch.ts";

/**
 * What the Worker's `wrangler.jsonc` binds for the server. Its settings are in `GROVEINDEX_SETTINGS`, or
 * values of the Worker itself, as its secrets are.
 */
export interface GroveIndexBindings {
  GROVEINDEX_SERVER: DurableObjectNamespace<GroveIndexServer>;
  GROVEINDEX_ROUTER: DurableObjectNamespace<GroveIndexRouter>;
  GROVEINDEX_DEPLOY: WorkerVersionMetadata;
  GROVEINDEX_SETTINGS?: unknown;
  GROVEINDEX_CONFIG_JSON?: string;
  AWS_ACCESS_KEY_ID?: string;
  AWS_SECRET_ACCESS_KEY?: string;
  AWS_SESSION_TOKEN?: string;
}
type Env = GroveIndexBindings;
/** What a call of the server needs. A host can have its `version_metadata` under another name. */
type Calls = Omit<Env, "GROVEINDEX_DEPLOY">;

const PORT = 7700;
/** Tells a server that follows the index to take it over. */
const SIGUSR2 = 12;
/** How long a request waits for a server that is starting. */
const WAIT_MS = 30_000;
/** Names the slot that serves, on an answer that came through the other one. */
const SERVING = "x-groveindex-serving";
/** On a request that one slot hands to the other, whose own server answers it. */
const HANDED = "x-groveindex-handed";
/** The requests that only the server that writes the index answers. */
const WRITERS =
  /^\/mcp$|^\/v1\/(snapshots|reindex)(\/|$)|\/(sync|put|patch|remove|pending|held-views|held-documents)$|\/collections\/[^/]+\/parts\/|\/jobs\//;

/** Whether a plan's servers take the index over by themselves, so that two of them run. */
const isPair = (plan: Plan | undefined) => plan?.settings.GROVEINDEX_TAKE_OVER === "true";

const location = (env: Calls) => {
  const { SERVER_LOCATION } = withSettings(env);
  return SERVER_LOCATION ? (String(SERVER_LOCATION) as DurableObjectLocationHint) : undefined;
};
const slot = (env: Calls, name: Slot) =>
  env.GROVEINDEX_SERVER.getByName(name, { locationHint: location(env) });
const router = (env: Calls) =>
  env.GROVEINDEX_ROUTER.getByName("router", { locationHint: location(env) });

/** Decides which slot serves. Requests go to the slot itself, not through here. */
export class GroveIndexRouter extends DurableObject<Env> {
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

  async deployment(): Promise<Deployment> {
    // Only the server class sees the configured image and any bindings a host remaps.
    // A metadata-only instance never runs a Container or restores a running slot's alarm.
    const metadata = this.env.GROVEINDEX_SERVER.getByName("deployment", {
      locationHint: location(this.env),
    });
    return this.#switch.deployment(await metadata.target());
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
              GROVEINDEX_WANTED_REGION: location(env) ?? "",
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

  override async alarm(): Promise<void> {
    await this.#keeper.alarm();
    // Begins the update that a deploy asked for. Cloudflare can take 15 minutes after a deploy to run
    // the cron trigger, and this alarm goes on. Not awaited: the look comes back to this slot.
    if (this.#plan)
      router(this.env)
        .look()
        .catch(() => {});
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
    return { ...(await this.target()), pair: isPair(this.#plan) };
  }

  async target(): Promise<Deployed> {
    const { version } = await deployed(this.env, this.#container.images.server!);
    return { version, deploy: this.env.GROVEINDEX_DEPLOY.id };
  }

  async writes(): Promise<boolean> {
    return this.#container.running && (await this.#ok("/writez"));
  }

  async yields(): Promise<void> {
    this.ctx.storage.kv.delete("serves");
  }

  /** The other slot, when this one's server cannot answer the request and that one's can. */
  async #abler(request: Request): Promise<Slot | undefined> {
    const plan = this.#plan!;
    const name: Slot = this.env.GROVEINDEX_SERVER.idFromName("a").equals(this.ctx.id) ? "b" : "a";
    const second = slot(this.env, name);
    const writer = WRITERS.test(new URL(request.url).pathname);
    if (writer ? await this.writes() : await this.#answers()) return undefined;
    const abler = writer ? second.writes() : second.ready(plan.version);
    return (await abler.catch(() => false)) ? name : undefined;
  }

  /** Whether the server is known to take requests. */
  async #answers(): Promise<boolean> {
    if (!this.#container.running) return false;
    return this.#up === this.#keeper.last?.at || (await this.#ok("/readyz"));
  }

  async ready(version: string): Promise<boolean> {
    return (await this.readiness(version)) === true;
  }

  async readiness(version: string): Promise<true | NotReady> {
    if (this.#keeper.last?.version !== version) return { reason: "timeout" };
    if (!this.#container.running) {
      const exitCode = this.#keeper.stoppedCode;
      return exitCode === undefined ? { reason: "stopped" } : { reason: "stopped", exitCode };
    }
    return (await this.#ok("/readyz")) || { reason: "running" };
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
    const handed = request.headers.has(HANDED);
    // Having a plan is not enough: during an update, the slot that is getting ready has one too. And
    // the router's answer can be from before this slot was stopped, so it is asked again.
    while (!handed && (!this.#plan || !kv.get("serves"))) {
      const serving = await router(this.env).serving();
      if (!this.env.GROVEINDEX_SERVER.idFromName(serving).equals(this.ctx.id)) {
        const answer = await slot(this.env, serving).fetch(request);
        const told = new Response(answer.body, answer);
        told.headers.set(SERVING, serving);
        return told;
      }
      if (this.#plan) kv.put("serves", true);
    }
    const abler = !handed && isPair(this.#plan) && (await this.#abler(request));
    if (abler) {
      const headers = new Headers(request.headers);
      headers.set(HANDED, "1");
      return slot(this.env, abler).fetch(new Request(request, { headers }));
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

async function ask(given: Request, env: Calls): Promise<Response> {
  let request = given;
  if (given.headers.has(HANDED)) {
    // Only a slot says this.
    const headers = new Headers(given.headers);
    headers.delete(HANDED);
    request = new Request(given, { headers });
  }
  const answer = await slot(env, serving).fetch(request);
  const now = answer.headers.get(SERVING);
  if (!now) return answer;
  serving = now as Slot;
  const plain = new Response(answer.body, answer);
  plain.headers.delete(SERVING);
  return plain;
}

/** Answers a request that carries a key or token of the server. */
async function answer(request: Request, env: Calls): Promise<Response> {
  const holder = await known(
    request.headers.get("authorization"),
    env.GROVEINDEX_CONFIG_JSON ?? "",
  );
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
}

/** The server that this Worker runs. Its two Durable Object classes are exported from the Worker's main file. */
export function groveIndex(env: Omit<GroveIndexBindings, "GROVEINDEX_DEPLOY">) {
  return {
    /** Sends the server a request, as `fetch` does. Only the path of the URL counts. */
    fetch: (input: RequestInfo | URL, init?: RequestInit): Promise<Response> =>
      answer(input instanceof Request && !init ? input : new Request(input, init), env),
    /** Reads which deploy serves, without starting the server or advancing an update. */
    async deployment(): Promise<Deployment> {
      const result = await router(env).deployment();
      // During a gradual rollout the objects can still see an earlier deploy.
      const deploy = (env as Partial<Env>).GROVEINDEX_DEPLOY?.id;
      return deploy && deploy !== result.deploy ? { deploy, state: "pending" } : result;
    },
    /** For the cron trigger of every minute: starts the server, begins updates and has it looked after. */
    scheduled: (): Promise<void> => router(env).look(),
  };
}
