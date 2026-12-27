/**
 * Keeps the server's Container running, for as long as its slot has something to run.
 *
 * Only the alarm starts or stops the Container. A Durable Object has one alarm and runs one at a time,
 * so two of them never act at once. A request, the cron trigger or the Container's end can only bring
 * the next alarm forward, never to before the pause after a failed start is over, or set one that is lost.
 */

/** How often the alarm looks, also when nothing happens. Its look keeps the Container awake. */
export const LOOK_MS = 60_000;
/** Cloudflare's longest inactivity timeout: how long the Container would outlive a missing alarm. */
const INACTIVE_MS = 6 * 60 * 60_000;
/**
 * Between two starts are at least 2 s, and twice as long after each start that lasted less than
 * `STEADY_MS`, up to a minute. Cloudflare has no such pause of its own.
 */
const FIRST_PAUSE_MS = 2_000;
const STEADY_MS = 10 * 60_000;
/** What the server may take to close its store once its requests are over. */
const CLOSE_MS = 10_000;
const SIGTERM = 15;
/**
 * The exit code of a server that is to be started again: another one took the index over from it,
 * or the next start repairs the index. That start failed at nothing.
 */
const START_AGAIN = 75;
/** The exit code in what a Container's end is reported with: a field, or the last word of the message. */
const exitCode = (error: unknown) =>
  Number(
    (error as { exitCode?: unknown }).exitCode ?? /\bexit code:? (\d+)$/.exec(String(error))?.[1],
  );

/** What this uses of a Durable Object's Container and storage. */
export interface Machine<Options> {
  container: {
    readonly running: boolean;
    start(options: Options & { labels: Record<string, string> }): void;
    monitor(): Promise<void>;
    signal(signal: number): void;
    destroy(): Promise<void>;
    inspect(): Promise<{ image: string; labels: Record<string, string> } | null>;
    setInactivityTimeout(ms: number): Promise<void>;
  };
  storage: {
    getAlarm(): Promise<number | null>;
    setAlarm(at: number): Promise<void>;
    deleteAlarm(): Promise<void>;
    kv: {
      get<T>(key: string): T | undefined;
      put<T>(key: string, value: T): void;
      delete(key: string): void;
    };
  };
}

/** The last start. */
export interface Start {
  at: number;
  /** What it was started with, as `Wanted` names them. */
  version: string;
  stopMs: number;
  /** The starts of this version before it that each followed the one before within `STEADY_MS`. */
  quick: number;
  /** How many times the Container of this version stopped by itself and was started again. */
  restarts: number;
}

/** When a Container of this version may be started. Only the version that failed has to wait. */
const nextStart = (last: Start | undefined, version: string) =>
  last?.version === version ? last.at + Math.min(FIRST_PAUSE_MS * 2 ** last.quick, LOOK_MS) : 0;

export interface Wanted<Options> {
  /** What to start the Container with. */
  options: (restarts: number) => Options;
  /** Names the image, size and settings. A Container started with others is replaced. */
  version: string;
  /** How long the server's own stop may take for its requests. */
  stopMs: number;
}

export class Keeper<Options> {
  readonly #machine: Machine<Options>;
  readonly #wanted: () => Wanted<Options> | undefined;
  /** The start that is watched, and a promise that resolves when its Container has ended. */
  #watched: { at: number | undefined; end: Promise<void>; exitCode?: number } | undefined;

  /** `wanted` is undefined for a slot that must not run. */
  constructor(machine: Machine<Options>, wanted: () => Wanted<Options> | undefined) {
    this.#machine = machine;
    this.#wanted = wanted;
  }

  get last(): Start | undefined {
    return this.#machine.storage.kv.get<Start>("start");
  }

  /** Only the monitor for the current start can explain its exit. */
  get stoppedCode(): number | undefined {
    return this.#watched?.at === this.last?.at ? this.#watched?.exitCode : undefined;
  }

  /** Has a stopped Container started as soon as it may be, and a running one looked after. */
  async wake(): Promise<void> {
    const { container, storage } = this.#machine;
    if (container.running) return this.#look();
    const wanted = this.#wanted();
    if (!wanted) return;
    const at = Math.max(Date.now(), nextStart(this.last, wanted.version));
    const set = await storage.getAlarm();
    if (set === null || set > at) await storage.setAlarm(at);
  }

  /** Has a slot that no longer has anything to run stop its Container, and says whether it has. */
  async retire(): Promise<boolean> {
    const { container, storage } = this.#machine;
    if (container.running) await storage.setAlarm(Date.now());
    else await this.#rest();
    return !container.running;
  }

  /** Nothing is due for a slot without a server. Should it run the same version again, it starts afresh. */
  async #rest(): Promise<void> {
    this.#machine.storage.kv.delete("start");
    await this.#machine.storage.deleteAlarm();
  }

  async alarm(): Promise<void> {
    const { container, storage } = this.#machine;
    // First, so that no failure below is the last look.
    await storage.setAlarm(Date.now() + LOOK_MS);
    try {
      if (container.running && (await this.#outdated(this.#wanted()?.version))) await this.#stop();
      if (!container.running) {
        const wanted = this.#wanted();
        if (!wanted) return await this.#rest();
        await this.#start(wanted);
      }
    } catch (error) {
      console.error(`The server could not be started: ${error}`);
    }
    await this.hold();
  }

  /** Watches the running Container and keeps it. Both are lost with the Durable Object's memory. */
  async hold(): Promise<void> {
    if (!this.#machine.container.running) return;
    this.#watch();
    try {
      await Promise.all([this.#look(), this.#machine.container.setInactivityTimeout(INACTIVE_MS)]);
    } catch (error) {
      console.error(`The running server could not be kept: ${error}`);
    }
  }

  /** Sets the next look if there is none: Cloudflare gives up on an alarm that keeps failing. */
  async #look(): Promise<void> {
    const { storage } = this.#machine;
    if ((await storage.getAlarm()) === null) await storage.setAlarm(Date.now() + LOOK_MS);
  }

  async #start({ options, version, stopMs }: Wanted<Options>): Promise<void> {
    const { container, storage } = this.#machine;
    const { last } = this;
    const at = Date.now();
    if (at < nextStart(last, version)) return this.wake();
    // A new version starts afresh.
    const again = last?.version === version;
    const start: Start = {
      at,
      version,
      stopMs,
      quick: again && at - last.at < STEADY_MS ? last.quick + 1 : 0,
      restarts: again ? last.restarts + 1 : 0,
    };
    storage.kv.put("start", start);
    container.start({ ...options(start.restarts), labels: { version } });
    // Also when it has already failed.
    this.#watch();
    console.log(`Started the server. Restarts so far: ${start.restarts}.`);
  }

  async #outdated(version: string | undefined): Promise<boolean> {
    if (version === undefined) return true;
    const running = await this.#machine.container.inspect();
    // A Container that is still starting has no image yet. The next look sees it.
    return running !== null && running.image !== "" && running.labels.version !== version;
  }

  /** Lets the server finish its requests and close its store, as the next one opens the same store. */
  async #stop(): Promise<void> {
    const { container } = this.#machine;
    console.log("Stopping the server, as another version was deployed.");
    container.signal(SIGTERM);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, (this.last?.stopMs ?? 0) + CLOSE_MS);
    });
    await Promise.race([this.#watch(), late]);
    clearTimeout(timer);
    if (container.running) await container.destroy();
  }

  /** Has the Container started again when it ends. Should its end go unseen, the next look finds it. */
  #watch(): Promise<void> {
    const at = this.last?.at;
    if (this.#watched && this.#watched.at === at) return this.#watched.end;
    const end = this.#machine.container
      .monitor()
      .then(
        () => ({ why: "exit code 0", code: 0 }),
        (error) => ({ why: String(error), code: exitCode(error) }),
      )
      .then(({ why, code }) => {
        console.error(`The server stopped: ${why}`);
        if (this.#watched?.end === end && Number.isSafeInteger(code) && code >= 0 && code <= 255)
          this.#watched.exitCode = code;
        const { last } = this;
        if (last && code === START_AGAIN)
          this.#machine.storage.kv.put("start", { ...last, quick: 0 } satisfies Start);
        return this.wake();
      });
    this.#watched = { at, end };
    return end;
  }
}
