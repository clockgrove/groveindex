import { type Embedder, type EmbedderInput, normalize } from "../embedder.ts";
import { GroveIndexError } from "../errors.ts";
import { catalogModel, defaultBaseURL, maxInputsFor, openrouterProvider } from "./catalog.ts";
import {
  loadRoute,
  type RouteClient,
  type RouteCost,
  type RouteFactory,
  type RouteName,
  type RouteUsage,
  rateLimitedFrom,
} from "./route.ts";

export interface HostedOptions {
  route: RouteName;
  vendor: string;
  model: string;
  /** The environment variable that holds the API key; the key itself is never passed in. */
  key: { keyEnv: string };
  dimension?: number;
  inputs?: EmbedderInput[];
  env?: Record<string, string | undefined>;
  fetch?: typeof fetch;
  baseURL?: string;
  region?: string;
  /**
   * The model's own tokenizer, when the caller has one: tokens of one text. With it `pending()`
   * counts tokens and prices text from the table; without it text has no price (`"unknown"`).
   */
  countTokens?: (text: string) => number;
  /** Route only to zero-data-retention endpoints; openrouter only. */
  zdr?: boolean;
  /** Route only to providers that do not collect data; openrouter only. */
  dataCollection?: "deny";
  /** The OpenRouter provider slug to pin; openrouter only. Default: the one docs/openrouter.md lists; required for a model it does not list. */
  provider?: string;
  /** Called after each successful request with what it used and cost. An error it throws reaches the caller as thrown and stops the call; that request is already in `usage`. */
  onUsage?: (usage: HostedUsage) => void;
}

/** One successful request: its size and what the service reported, never an estimate and never the key. */
export interface HostedUsage {
  route: RouteName;
  vendor: string;
  model: string;
  input: EmbedderInput;
  /** Inputs in the request. */
  count: number;
  promptTokens?: number;
  /** As the service reports it (openrouter: credits). */
  cost?: number;
  isByok?: boolean;
}

const USAGE_KEPT = 1000;

/** Carries an error `onUsage` threw past the route's error handling, so the caller gets it as thrown. */
class UsageCallbackFailure {
  readonly cause: unknown;
  constructor(cause: unknown) {
    this.cause = cause;
  }
}

/** What a hosted embedder says about itself; holds the variable's name, never the key. */
export interface HostedDescriptor {
  route: RouteName;
  vendor: string;
  model: string;
  keyEnv: string;
  inputs: EmbedderInput[];
}

export interface HostedEmbedder extends Embedder {
  readonly hosted: HostedDescriptor;
  /** The caller's token counter (`HostedOptions.countTokens`), if given. */
  readonly countTokens?: (text: string) => number;
  /** The last 1000 successful requests, oldest first. */
  readonly usage: readonly HostedUsage[];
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
  readonly usage: HostedUsage[] = [];
  embedImages?: (images: Uint8Array[]) => Promise<Float32Array[]>;
  embedAudio?: (clips: Uint8Array[]) => Promise<Float32Array[]>;
  embedVideo?: (clips: Uint8Array[]) => Promise<Float32Array[]>;
  #key: string;
  #options: HostedOptions;
  #factory: RouteFactory | undefined;
  #limit: number;
  #client: RouteClient | undefined;
  #requests = 0;
  #usdRecords = 0;
  #usd = 0;
  #units: Record<string, number> = {};

  constructor(options: HostedOptions, seam: HostedSeam) {
    const { route, vendor, model } = options;
    const keyEnv = options.key?.keyEnv;
    if (typeof keyEnv !== "string" || keyEnv === "") {
      throw new GroveIndexError("invalid_input", "a hosted embedder needs key: { keyEnv: NAME }");
    }
    const key = (options.env ?? process.env)[keyEnv];
    if (key === undefined || key === "") {
      throw new GroveIndexError(
        "credential_missing",
        `the environment variable ${keyEnv} is not set`,
        { details: { keyEnv }, hint: `set ${keyEnv} to the ${route} API key` },
      );
    }
    if (
      (options.zdr !== undefined ||
        options.dataCollection !== undefined ||
        options.provider !== undefined) &&
      route !== "openrouter"
    ) {
      throw new GroveIndexError(
        "invalid_input",
        "zdr, dataCollection and provider apply to the openrouter route only",
      );
    }
    if (options.provider === "") {
      throw new GroveIndexError("invalid_input", "provider must not be empty");
    }
    if (
      route === "openrouter" &&
      options.provider === undefined &&
      openrouterProvider(vendor, model) === undefined
    ) {
      throw new GroveIndexError(
        "invalid_input",
        `${vendor}/${model} is not in OpenRouter's list in docs/openrouter.md; give provider, the OpenRouter provider slug to pin`,
      );
    }
    if (options.dataCollection !== undefined && options.dataCollection !== "deny") {
      throw new GroveIndexError("invalid_input", 'dataCollection must be "deny"');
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
    this.#limit = maxInputsFor(route, vendor);
    this.id = `${route}/${vendor}/${model}`;
    this.revision = `${known?.version ?? model}+d${dimension}+${known?.dtype ?? "float32"}`;
    this.dimension = dimension;
    this.inputs = [...inputs];
    this.hosted = { route, vendor, model, keyEnv, inputs: [...inputs] };
    if (options.countTokens !== undefined) this.countTokens = options.countTokens;
    const kinds = {
      embedImages: "image",
      embedAudio: "audio",
      embedVideo: "video",
    } as const;
    for (const [method, kind] of Object.entries(kinds) as [keyof typeof kinds, EmbedderInput][]) {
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

  async #embed(kind: EmbedderInput, items: (string | Uint8Array)[]): Promise<Float32Array[]> {
    const out: Float32Array[] = [];
    try {
      for (let i = 0; i < items.length; i += this.#limit) {
        this.#client ??= await this.#build();
        const batch = items.slice(i, i + this.#limit);
        const res = await this.#client.embed(kind, batch);
        this.#requests++;
        const raw = Array.isArray(res) ? res : res.vectors;
        if (raw.length !== batch.length) {
          throw new GroveIndexError(
            "remote_failed",
            `${this.id} returned ${raw.length} vectors for ${batch.length} inputs`,
          );
        }
        for (const v of raw) {
          if (v.length !== this.dimension) {
            throw new GroveIndexError(
              "embedder_changed",
              `${this.id} returned ${v.length} dimensions, expected ${this.dimension}`,
              {
                details: { expected: this.dimension, got: v.length },
                hint: "the hosted model changed or the configured dimension is wrong",
              },
            );
          }
          out.push(normalize(Float32Array.from(v)));
        }
        this.#recordUsage(kind, batch.length, Array.isArray(res) ? undefined : res.usage);
      }
    } catch (err) {
      if (err instanceof UsageCallbackFailure) throw err.cause;
      const limited = rateLimitedFrom(err);
      throw this.#scrubbed(limited ?? err);
    }
    return out;
  }

  #recordUsage(input: EmbedderInput, count: number, reported: RouteUsage | undefined): void {
    const o = this.#options;
    const entry: HostedUsage = { route: o.route, vendor: o.vendor, model: o.model, input, count };
    if (reported?.promptTokens !== undefined) entry.promptTokens = reported.promptTokens;
    if (reported?.cost !== undefined) entry.cost = reported.cost;
    if (reported?.isByok !== undefined) entry.isByok = reported.isByok;
    this.usage.push(entry);
    if (this.usage.length > USAGE_KEPT) this.usage.splice(0, this.usage.length - USAGE_KEPT);
    try {
      o.onUsage?.({ ...entry });
    } catch (err) {
      // The caller's own error reaches the caller as thrown, and no further batch is sent.
      throw new UsageCallbackFailure(err);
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
      ...(o.zdr === undefined ? {} : { zdr: o.zdr }),
      ...(o.dataCollection === undefined ? {} : { dataCollection: o.dataCollection }),
      ...(o.provider === undefined ? {} : { provider: o.provider }),
    });
  }
}

/** A hosted embedder: its key comes from the named environment variable, its client is built on first use. */
export function hostedEmbedder(options: HostedOptions, seam: HostedSeam = {}): HostedEmbedder {
  return new Hosted(options, seam);
}
