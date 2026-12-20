import {
  type Embedder,
  type EmbedderInput,
  type JobEmbedding,
  type JobStatus,
  normalize,
} from "../embedder.ts";
import { GroveIndexError } from "../errors.ts";
import { catalogModel, defaultBaseURL, maxInputsFor, ROUTES } from "./catalog.ts";
import {
  type HostedInput,
  loadRoute,
  type RouteClient,
  type RouteCost,
  type RouteFactory,
  type RouteName,
  rateLimitedFrom,
} from "./route.ts";

export interface HostedOptions {
  route: RouteName;
  vendor: string;
  model: string;
  /**
   * Where the credential comes from, exactly one: the environment variable that holds the API key
   * (the key itself is never passed in), or a named AWS profile (route `bedrock` only).
   */
  key: { keyEnv: string } | { profile: string };
  dimension?: number;
  inputs?: HostedInput[];
  env?: Record<string, string | undefined>;
  fetch?: typeof fetch;
  baseURL?: string;
  region?: string;
  /**
   * The model's own tokenizer, when the caller has one: tokens of one text. With it `pending()`
   * counts tokens and prices text from the table; without it text has no price (`"unknown"`).
   */
  countTokens?: (text: string) => number;
  /** Polling for the inputs the model embeds as jobs (video, audio, some images). */
  jobs?: { pollIntervalMs?: number; timeoutMs?: number };
}

/** What a hosted embedder says about itself; holds the variable's name, never the key. */
export interface HostedDescriptor {
  route: RouteName;
  vendor: string;
  model: string;
  keyEnv?: string;
  profile?: string;
  inputs: HostedInput[];
}

export interface HostedEmbedder extends Embedder {
  readonly hosted: HostedDescriptor;
  /** The caller's token counter (`HostedOptions.countTokens`), if given. */
  readonly countTokens?: (text: string) => number;
  /** Present when the model takes documents: each item is one page image. */
  embedDocuments?: (pages: Uint8Array[]) => Promise<Float32Array[]>;
  /** What this embedder's responses have reported costing so far. */
  spent(): HostedSpend;
}

/** What the responses reported, summed; never estimated from the price table. */
export interface HostedSpend {
  /** Route responses that came back with vectors. */
  requests: number;
  /** Dollars the responses reported, or `"unknown"` once any counted response reported none. */
  usd: number | "unknown";
  billedUnits: Record<string, number>;
}

/** Test seam: replaces the route registry. */
export interface HostedSeam {
  factory?: RouteFactory;
  /** The route SDK's HTTP handler, where its SDK takes one. */
  requestHandler?: unknown;
}

const REDACTED = "[redacted]";

class Hosted implements HostedEmbedder {
  readonly id: string;
  readonly revision: string;
  readonly dimension: number;
  readonly paid = true;
  readonly inputs: EmbedderInput[];
  readonly hosted: HostedDescriptor;
  readonly countTokens?: (text: string) => number;
  readonly jobs?: JobEmbedding;
  embedImages?: (images: Uint8Array[]) => Promise<Float32Array[]>;
  embedAudio?: (clips: Uint8Array[]) => Promise<Float32Array[]>;
  embedVideo?: (clips: Uint8Array[]) => Promise<Float32Array[]>;
  /** One page image per item. */
  embedDocuments?: (pages: Uint8Array[]) => Promise<Float32Array[]>;
  #key: string;
  #options: HostedOptions;
  #factory: RouteFactory | undefined;
  #limit: number;
  #seam: HostedSeam;
  #concurrency: number;
  #client: Promise<RouteClient> | undefined;
  #requests = 0;
  #usdRecords = 0;
  #usd = 0;
  #units: Record<string, number> = {};

  constructor(options: HostedOptions, seam: HostedSeam) {
    const { route, vendor, model } = options;
    const given = (options.key ?? {}) as { keyEnv?: unknown; profile?: unknown };
    const names = [given.keyEnv, given.profile].filter((v) => v !== undefined);
    const keyEnv = given.keyEnv;
    const profile = given.profile;
    if (names.length !== 1 || typeof names[0] !== "string" || names[0] === "") {
      throw new GroveIndexError(
        "invalid_input",
        "a hosted embedder needs exactly one of key: { keyEnv: NAME } and key: { profile: NAME }",
      );
    }
    if (profile !== undefined && route !== "bedrock") {
      throw new GroveIndexError("invalid_input", `the ${route} route takes keyEnv, not a profile`);
    }
    let key = "";
    if (typeof keyEnv === "string") {
      key = (options.env ?? process.env)[keyEnv] ?? "";
      if (key === "") {
        throw new GroveIndexError(
          "credential_missing",
          `the environment variable ${keyEnv} is not set`,
          { details: { keyEnv }, hint: `set ${keyEnv} to the ${route} API key` },
        );
      }
    }
    const known = catalogModel(route, vendor, model);
    const dimension = options.dimension ?? known?.dims;
    if (dimension === undefined) {
      throw new GroveIndexError(
        "invalid_input",
        `${route}/${vendor}/${model} is not in the catalog; give its dimension`,
      );
    }
    if (
      !Number.isInteger(dimension) ||
      dimension <= 0 ||
      (known && !known.allowedDims.includes(dimension))
    ) {
      throw new GroveIndexError("invalid_input", `${model} does not give ${dimension} dimensions`, {
        details: { dimension, allowed: known?.allowedDims },
      });
    }
    const inputs = options.inputs ?? known?.inputs ?? ["text"];
    if (known) {
      const bad = inputs.filter((i) => !known.inputs.includes(i));
      if (bad.length > 0) {
        throw new GroveIndexError("invalid_input", `${model} does not take ${bad.join(", ")}`);
      }
    }
    if (!inputs.includes("text")) {
      throw new GroveIndexError("invalid_input", "a hosted embedder must take text");
    }
    this.#key = key;
    this.#options = options;
    this.#factory = seam.factory;
    this.#seam = seam;
    this.#concurrency = ROUTES[route].concurrency;
    this.#limit = maxInputsFor(route, vendor);
    this.id = `${route}/${vendor}/${model}`;
    this.revision = `${known?.version ?? model}+d${dimension}+${known?.dtype ?? "float32"}`;
    this.dimension = dimension;
    this.inputs = inputs.filter((i): i is EmbedderInput => i !== "document");
    this.hosted = {
      route,
      vendor,
      model,
      ...(typeof keyEnv === "string" ? { keyEnv } : { profile: profile as string }),
      inputs: [...inputs],
    };
    if (options.countTokens !== undefined) this.countTokens = options.countTokens;
    const pollIntervalMs = options.jobs?.pollIntervalMs ?? 5000;
    const timeoutMs = options.jobs?.timeoutMs ?? 3_600_000;
    for (const [name, v] of [
      ["pollIntervalMs", pollIntervalMs],
      ["timeoutMs", timeoutMs],
    ] as const) {
      if (typeof v !== "number" || !Number.isFinite(v) || v < 0) {
        throw new GroveIndexError("invalid_input", `jobs.${name} must be a non-negative number`);
      }
    }
    const jobInputs = this.inputs.filter((i) => known?.jobInputs?.includes(i));
    if (jobInputs.length > 0) {
      this.jobs = {
        inputs: jobInputs,
        pollIntervalMs,
        timeoutMs,
        submit: (kind, media) => this.#job((jobs) => jobs.submit(kind, media)),
        poll: async (job): Promise<JobStatus> => {
          const r = await this.#job((jobs) => jobs.poll(job));
          if (r.status !== "ready") return r;
          return {
            status: "ready",
            segments: r.segments.map((s) => {
              this.#checkDimension(s.vector.length);
              return { ...s, vector: normalize(Float32Array.from(s.vector)) };
            }),
          };
        },
      };
    }
    const kinds = {
      embedImages: "image",
      embedAudio: "audio",
      embedVideo: "video",
      embedDocuments: "document",
    } as const;
    for (const [method, kind] of Object.entries(kinds) as [keyof typeof kinds, HostedInput][]) {
      if (inputs.includes(kind)) this[method] = (items) => this.#embed(kind, items);
    }
  }

  embedTexts(texts: string[]): Promise<Float32Array[]> {
    return this.#embed("text", texts);
  }

  spent(): HostedSpend {
    return {
      requests: this.#requests,
      usd: this.#usdRecords < this.#requests ? "unknown" : this.#usd,
      billedUnits: { ...this.#units },
    };
  }

  #record = (cost: RouteCost): void => {
    if (typeof cost.usd === "number" && Number.isFinite(cost.usd)) {
      this.#usd += cost.usd;
      this.#usdRecords++;
    }
    for (const [k, n] of Object.entries(cost.billedUnits ?? {})) {
      if (Number.isFinite(n)) this.#units[k] = (this.#units[k] ?? 0) + n;
    }
  };

  #scrub(text: string): string {
    return this.#key === "" ? text : text.split(this.#key).join(REDACTED);
  }

  #scrubbed(err: unknown): GroveIndexError {
    const o = this.#options;
    if (err instanceof GroveIndexError) {
      let details: Record<string, unknown> = {};
      try {
        details = JSON.parse(this.#scrub(JSON.stringify(err.details)));
      } catch {}
      return new GroveIndexError(err.code, this.#scrub(err.message), {
        hint: err.hint === undefined ? undefined : this.#scrub(err.hint),
        details,
      } as { hint?: string; details?: Record<string, unknown> });
    }
    const text = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
    return new GroveIndexError(
      "remote_failed",
      this.#scrub(`${o.route}/${o.vendor}/${o.model} failed: ${text}`),
      { details: { route: o.route, vendor: o.vendor, model: o.model } },
    );
  }

  #checkDimension(got: number): void {
    if (got !== this.dimension) {
      throw new GroveIndexError(
        "embedder_changed",
        `${this.id} returned ${got} dimensions, expected ${this.dimension}`,
        {
          details: { expected: this.dimension, got },
          hint: "the hosted model changed or the configured dimension is wrong",
        },
      );
    }
  }

  async #job<T>(run: (jobs: NonNullable<RouteClient["jobs"]>) => Promise<T>): Promise<T> {
    try {
      const jobs = (await this.#connect()).jobs;
      if (jobs === undefined) {
        throw new GroveIndexError("remote_failed", `${this.id} has no job route`);
      }
      return await run(jobs);
    } catch (err) {
      throw this.#scrubbed(rateLimitedFrom(err) ?? err);
    }
  }

  async #embed(kind: HostedInput, items: (string | Uint8Array)[]): Promise<Float32Array[]> {
    const batches: (string | Uint8Array)[][] = [];
    for (let i = 0; i < items.length; i += this.#limit)
      batches.push(items.slice(i, i + this.#limit));
    const results: Float32Array[][] = new Array(batches.length);
    let next = 0;
    let failed = false;
    let first: unknown;
    const worker = async () => {
      while (!failed && next < batches.length) {
        const at = next++;
        try {
          results[at] = await this.#one(kind, batches[at] as (string | Uint8Array)[]);
        } catch (err) {
          if (!failed) first = err;
          failed = true;
        }
      }
    };
    const workers = Math.min(this.#concurrency, batches.length);
    await Promise.all(Array.from({ length: workers }, worker));
    if (failed) {
      const limited = rateLimitedFrom(first);
      throw this.#scrubbed(limited ?? first);
    }
    return results.flat();
  }

  async #one(kind: HostedInput, batch: (string | Uint8Array)[]): Promise<Float32Array[]> {
    const client = await this.#connect();
    const raw = await client.embed(kind, batch);
    this.#requests++;
    if (raw.length !== batch.length) {
      throw new GroveIndexError(
        "remote_failed",
        `${this.id} returned ${raw.length} vectors for ${batch.length} inputs`,
      );
    }
    return raw.map((v) => {
      this.#checkDimension(v.length);
      return normalize(Float32Array.from(v));
    });
  }

  async #connect(): Promise<RouteClient> {
    const building = (this.#client ??= this.#build());
    try {
      return await building;
    } catch (err) {
      if (this.#client === building) this.#client = undefined;
      throw err;
    }
  }

  async #build(): Promise<RouteClient> {
    const o = this.#options;
    const factory = this.#factory ?? (await loadRoute(o.route));
    return factory({
      key: this.#key,
      vendor: o.vendor,
      model: o.model,
      dimension: this.dimension,
      baseURL: o.baseURL ?? defaultBaseURL(o.route, o.region),
      fetch: o.fetch ?? globalThis.fetch,
      record: this.#record,
      inputs: this.inputs,
      ...(o.region === undefined ? {} : { region: o.region }),
      ...("profile" in o.key ? { profile: o.key.profile } : {}),
      ...(this.#seam.requestHandler === undefined
        ? {}
        : { requestHandler: this.#seam.requestHandler }),
    });
  }
}

/** A hosted embedder: its key comes from the named environment variable, its client is built on first use. */
export function hostedEmbedder(options: HostedOptions, seam: HostedSeam = {}): HostedEmbedder {
  return new Hosted(options, seam);
}
