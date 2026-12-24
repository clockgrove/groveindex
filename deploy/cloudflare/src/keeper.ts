/**
 * Keeps the server's Container running, for as long as the Durable Object exists.
 *
 * Only the alarm starts or stops the Container. A Durable Object has one alarm and runs one at a time,
 * so two of them never act at once. A request, or the Container's end, can only bring the next alarm
 * forward, and never to before the pause after a failed start is over.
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
    kv: { get<T>(key: string): T | undefined; put<T>(key: string, value: T): void };
  };
}

/** The last start. */
export interface Start {
  at: number;
  /** The starts before it that each followed the one before within `STEADY_MS`. */
  quick: number;
  /** How many times the Container stopped by itself and was started again. */
  restarts: number;
}

/** When a Container that was started so may be started again. */
const nextStart = ({ at, quick }: Start) => at + Math.min(FIRST_PAUSE_MS * 2 ** quick, LOOK_MS);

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
  readonly #wanted: () => Promise<Wanted<Options>>;
  /** The start that is watched, and a promise that resolves when its Container has ended. */
  #watched: { at: number | undefined; end: Promise<void> } | undefined;

  constructor(machine: Machine<Options>, wanted: () => Promise<Wanted<Options>>) {
    this.#machine = machine;
    this.#wanted = wanted;
  }

  get last(): Start | undefined {
    return this.#machine.storage.kv.get<Start>("start");
  }

  /** Has a stopped Container started as soon as it may be. */
  async wake(): Promise<void> {
    const { container, storage } = this.#machine;
    if (container.running) return;
    const at = Math.max(Date.now(), this.last ? nextStart(this.last) : 0);
    const set = await storage.getAlarm();
    if (set === null || set > at) await storage.setAlarm(at);
  }

  async alarm(): Promise<void> {
    const { container, storage } = this.#machine;
    // First, so that no failure below is the last look: Cloudflare gives up on an alarm that keeps failing.
    await storage.setAlarm(Date.now() + LOOK_MS);
    try {
      const wanted = await this.#wanted();
      const replaced = container.running && (await this.#outdated(wanted.version));
      if (replaced) await this.#stop(wanted.stopMs);
      if (!container.running) await this.#start(wanted, replaced);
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
      await this.#machine.container.setInactivityTimeout(INACTIVE_MS);
    } catch (error) {
      console.error(`The inactivity timeout was not set: ${error}`);
    }
  }

  async #start({ options, version }: Wanted<Options>, replaced: boolean): Promise<void> {
    const { container, storage } = this.#machine;
    const { last } = this;
    const at = Date.now();
    if (last && !replaced && at < nextStart(last)) return this.wake();
    const again = last !== undefined && !replaced;
    const start: Start = {
      at,
      quick: again && at - last.at < STEADY_MS ? last.quick + 1 : 0,
      restarts: (last?.restarts ?? 0) + (again ? 1 : 0),
    };
    storage.kv.put("start", start);
    container.start({ ...options(start.restarts), labels: { version } });
    // Also when it has already failed.
    this.#watch();
    console.log(`Started the server. Restarts so far: ${start.restarts}.`);
  }

  async #outdated(version: string): Promise<boolean> {
    const running = await this.#machine.container.inspect();
    // A Container that is still starting has no image yet. The next look sees it.
    return running !== null && running.image !== "" && running.labels.version !== version;
  }

  /** Lets the server finish its requests and close its store, as the next one opens the same store. */
  async #stop(stopMs: number): Promise<void> {
    const { container } = this.#machine;
    console.log("Stopping the server, to start it with what was deployed.");
    container.signal(SIGTERM);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, stopMs + CLOSE_MS);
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
        () => "exit code 0",
        (error) => String(error),
      )
      .then((why) => {
        console.error(`The server stopped: ${why}`);
        return this.wake();
      });
    this.#watched = { at, end };
    return end;
  }
}
