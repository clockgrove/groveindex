/**
 * Which of two servers takes the requests, and how an update moves them to the other one.
 *
 * Each server is a slot: a Durable Object with one Container. One slot serves. The other one has no
 * Container, and nothing wakes it, except during an update: then it starts the new version, takes the
 * requests once it is ready, and the old one is stopped. Where the servers take the index over by
 * themselves (`GROVEINDEX_TAKE_OVER`), the other slot runs a second server between updates too.
 *
 * What was decided is one record, written at once. Every step is taken from that record and can be
 * taken again, so this object can lose its memory at any moment and go on.
 */

export type Slot = "a" | "b";
const other = (slot: Slot): Slot => (slot === "a" ? "b" : "a");

/** How long a new version may take to be ready. */
export const READY_MS = 10 * 60_000;
/** How often an update looks whether its next step can be taken. */
export const STEP_MS = 3_000;

/** The version and the deploy that are in force. */
export interface Deployed {
  version: string;
  deploy: string;
  /** Whether what serves has a second server beside it, which takes the index over by itself. */
  pair?: boolean;
}

export type NotReady =
  | { reason: "timeout" | "running" | "unreachable" | "version-mismatch" }
  | { reason: "stopped"; exitCode?: number };

export type Deployment = { deploy: string } & (
  | { state: "pending" | "serving" | "updating" }
  | ({ state: "failed"; at: string } & NotReady)
);

/** What this uses of a slot. */
export interface Server {
  /**
   * Runs what is deployed now in place of what it ran, and says which version that is. `beside`
   * is where the server that serves keeps its index: one that keeps its own in the same place
   * follows that index until it is told to write. One with another place is a server of its own.
   */
  run(beside?: string): Promise<string>;
  /** Where its server keeps its index, or nothing when it runs none. */
  place(): Promise<string | undefined>;
  /** Has its server write the index from now on, and says whether it does. */
  write(): Promise<boolean>;
  /** Whether its server takes saves now. */
  writes(): Promise<boolean>;
  /** Has the slot ask who serves before it answers again. */
  yields(): Promise<void>;
  /** Whether the server of this version answers searches with its models and indexes loaded. */
  readiness(version: string): Promise<true | NotReady>;
  /**
   * Looks after the server that serves, which goes on with the version it has, and says what is
   * deployed now. It is told of the update that failed, if one did.
   */
  keep(failed?: Failed): Promise<Deployed>;
  /** Stops the server once its requests are over, and says whether it has stopped. */
  retire(): Promise<boolean>;
}

/** An update that was given up. */
export interface Failed {
  at: string;
  version: string;
  /** The deploy that asked for it. Only another one tries the same version again. */
  deploy: string;
}

export interface Route {
  serving: Slot;
  /** What the serving slot runs. */
  version: string;
  /** The version the other slot is starting, and since when. */
  update?: { version: string; since: number };
  /** The slot that must still be stopped. */
  stop?: Slot;
  failed?: Failed;
}

export interface Memory {
  setAlarm(at: number): Promise<void>;
  deleteAlarm(): Promise<void>;
  kv: { get<T>(key: string): T | undefined; put<T>(key: string, value: T): void };
}

export class Switch {
  readonly #memory: Memory;
  readonly #server: (slot: Slot) => Server;
  // The route survives eviction. The extra detail from the last probe does not.
  #failure: { at: string; detail: NotReady } | undefined;
  #looking: Promise<void> | undefined;

  constructor(memory: Memory, server: (slot: Slot) => Server) {
    this.#memory = memory;
    this.#server = server;
  }

  get route(): Route | undefined {
    return this.#memory.kv.get<Route>("route");
  }

  deployment({ deploy, version }: Deployed): Deployment {
    const route = this.route;
    if (route?.version === version) return { deploy, state: "serving" };
    if (route?.update?.version === version) return { deploy, state: "updating" };
    const failed = route?.failed;
    if (failed?.version === version && failed.deploy === deploy) {
      const { at } = failed;
      const detail =
        this.#failure?.at === at ? this.#failure.detail : { reason: "timeout" as const };
      return { deploy, state: "failed", at, ...detail };
    }
    return { deploy, state: "pending" };
  }

  /** The slot that takes the requests. The first call decides it. */
  async serving(): Promise<Slot> {
    if (!this.route) await this.look();
    return this.route!.serving;
  }

  /** Takes the steps that can be taken now, one look at a time. */
  look(): Promise<void> {
    return (this.#looking ??= this.#look().finally(() => {
      this.#looking = undefined;
    }));
  }

  async #look(): Promise<void> {
    // First, so that a step that fails is taken again. The cron trigger looks too, should this be lost.
    if (this.route?.update || this.route?.stop) await this.#memory.setAlarm(Date.now() + STEP_MS);
    const { serving = "a", failed } = this.route ?? {};
    const { version, deploy, pair = false } = await this.#server(serving).keep(failed);
    let route = this.route ?? this.#decide({ serving, version });

    if (route.stop) {
      if (!(await this.#takeOverWriting(route.stop))) return;
      route = this.#decide({ ...route, stop: undefined });
    }

    if (pair && !route.update && !route.stop) route = await this.#followed(route);

    if (version === route.version) {
      // What serves is what is deployed, so an update to anything else is off.
      if (route.update || route.failed)
        route = this.#decide({
          ...route,
          update: undefined,
          failed: undefined,
          stop: route.update && other(route.serving),
        });
    } else if (
      route.update?.version !== version &&
      !(route.failed?.version === version && route.failed.deploy === deploy)
    ) {
      route = this.#decide({ ...route, update: { version, since: Date.now() }, failed: undefined });
      console.log("Updating: the new server starts beside the old one.");
    }

    if (route.update) {
      const ready = await this.#begun(other(route.serving), version);
      if (ready === true) {
        route = this.#decide({ serving: other(route.serving), version, stop: route.serving });
        console.log("Updated: the new server takes the requests.");
      } else if (Date.now() - route.update.since > READY_MS) {
        const failed = { at: new Date().toISOString(), version, deploy };
        route = this.#decide({
          ...route,
          update: undefined,
          failed,
          stop: other(route.serving),
        });
        this.#failure = { at: failed.at, detail: ready };
        console.error(
          "The update failed: the new server was not ready in time. The old one stays.",
        );
        await this.#server(route.serving).keep(failed);
      }
    }

    if (route.stop && (await this.#takeOverWriting(route.stop)))
      route = this.#decide({ ...route, stop: undefined });
    if (route.update || route.stop) await this.#memory.setAlarm(Date.now() + STEP_MS);
    else {
      if (pair && version === route.version) await this.#standBy(other(route.serving));
      await this.#memory.deleteAlarm();
    }
  }

  /** Has the requests go to the second server once it has taken the index over by itself. */
  async #followed(route: Route): Promise<Route> {
    const [now, second] = [route.serving, other(route.serving)].map((slot) => this.#server(slot));
    try {
      if ((await now!.writes()) || !(await second!.writes())) return route;
      const next = this.#decide({ ...route, serving: other(route.serving) });
      console.log("The second server took the index over, and now takes the requests.");
      await now!.yields();
      return next;
    } catch (error) {
      console.error(`The two servers could not be asked which one writes: ${error}`);
      return this.route ?? route;
    }
  }

  /** Has the slot run a second server of what serves. */
  async #standBy(slot: Slot): Promise<void> {
    try {
      await this.#server(slot).run((await this.#server(other(slot)).place()) ?? "");
    } catch (error) {
      console.error(`The second server could not be started: ${error}`);
    }
  }

  /** Has the slot run this version, and says whether it is ready. One that cannot be reached is not. */
  async #begun(slot: Slot, version: string): Promise<true | NotReady> {
    try {
      const next = this.#server(slot);
      // Beside the one that serves: on the same index it follows until it takes it over.
      const beside = (await this.#server(other(slot)).place()) ?? "";
      if ((await next.run(beside)) !== version) return { reason: "version-mismatch" };
      return await next.readiness(version);
    } catch (error) {
      console.error(`The new server could not be reached: ${error}`);
      return { reason: "unreachable" };
    }
  }

  /**
   * Has the serving slot be the one that writes, and says whether it is. The other one stops first,
   * and all it has answered is in the bucket by then. The serving one then takes the index over
   * from the record it holds, so it never holds less.
   */
  async #takeOverWriting(old: Slot): Promise<boolean> {
    return (await this.#server(old).retire()) && (await this.#server(other(old)).write());
  }

  #decide(route: Route): Route {
    this.#memory.kv.put("route", route);
    return route;
  }
}
