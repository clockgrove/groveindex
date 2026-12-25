import {
  type Embedder,
  type EmbedderInput,
  type JobEmbedding,
  type JobEmbeddingStatus,
  normalize,
} from "../embedder.ts";
import { checkDeadline, readFetch } from "../deadline.ts";
import { GroveIndexError } from "../errors.ts";
import { CHARACTERS } from "../passages.ts";
import { operation } from "../telemetry.ts";
import { answered } from "./answers.ts";
import {
  catalogModel,
  defaultBaseURL,
  maxInputsFor,
  openrouterProvider,
  REQUEST_TOKENS,
  ROUTES,
} from "./catalog.ts";
import { pricesFor } from "./prices.ts";
import {
  cloudflareIds,
  type HostedInput,
  loadRoute,
  type Retention,
  type RouteClient,
  type RouteCost,
  type RouteContext,
  type RouteFactory,
  type RouteName,
  type RouteUsage,
  keyRejected,
  rateLimitedFrom,
  statusFrom,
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
  baseUrl?: string;
  region?: string;
  /** Cloudflare identifier variable names, defaulting to CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_GATEWAY_ID. */
  accountIdEnv?: string;
  gatewayIdEnv?: string;
  /**
   * The model's own tokenizer, when the caller has one: tokens of one text. With it `pending()`
   * counts tokens and prices text from the table; without it text has no price (`"unknown"`).
   */
  countTokens?: (text: string) => number;
  /** Polling for the inputs the model embeds as jobs (video, audio, some images). */
  jobs?: { pollIntervalMs?: number; timeoutMs?: number };
  /** Route only to providers that do not collect data; openrouter only. */
  dataCollection?: "deny";
  /** The OpenRouter provider slug to pin; openrouter only. Default: the one docs/openrouter.md lists; required for a model it does not list. */
  provider?: string;
  /**
   * `"zero"` (default) asks the cloudflare, gateway and openrouter routes for zero data retention; a model with no such host fails with its typed error.
   * `"provider-terms"` omits that request, so inputs go under the serving host's own retention terms (openrouter pins the catalog's retaining host where it has one).
   * Every direct vendor route follows the caller's own vendor account and requires `"provider-terms"`, as do Google's and OpenAI's own models on the cloudflare route.
   */
  retention?: Retention;
  /** Called after each successful request with what it used and cost. An error it throws reaches the caller as thrown and stops the call; that request is already in `usage`. */
  onUsage?: (usage: HostedUsage) => void;
}

/** One successful request: its size and what the service reported, never an estimate and never the key. */
export interface HostedUsage {
  route: RouteName;
  vendor: string;
  model: string;
  input: HostedInput;
  /** Inputs in the request. */
  count: number;
  promptTokens?: number;
  /** As the service reports it (openrouter: credits). */
  cost?: number;
  isByok?: boolean;
}

const USAGE_KEPT = 1000;

/** Carries an error the caller's own code threw past the route's error handling, so the caller gets it as thrown. */
class CallbackFailure {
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
  keyEnv?: string;
  profile?: string;
  retention: Retention;
  inputs: HostedInput[];
}

export interface HostedEmbedder extends Embedder {
  readonly hosted: HostedDescriptor;
  /** The caller's token counter (`HostedOptions.countTokens`), if given. */
  readonly countTokens?: (text: string) => number;
  /** Present when the model takes documents: each item is one page image. */
  embedDocuments?: (pages: Uint8Array[]) => Promise<Float32Array[]>;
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

/** Test and benchmark hooks for the hosted transport. */
export interface HostedSeam {
  factory?: RouteFactory;
  recordCloudflare?: (body: string, vector: number[]) => void;
  /** The route SDK's HTTP handler, where its SDK takes one. */
  requestHandler?: unknown;
}

const REDACTED = "[redacted]";

class Hosted implements HostedEmbedder {
  readonly id: string;
  readonly revision: string;
  readonly dimension: number;
  readonly passageModel = CHARACTERS;
  readonly paid = true;
  localQueries?: boolean;
  embedQueries?: (texts: string[]) => Promise<Float32Array[]>;
  ready?: () => boolean;
  warm?: () => Promise<void>;
  readonly inputs: EmbedderInput[];
  readonly hosted: HostedDescriptor;
  readonly countTokens?: (text: string) => number;
  readonly jobs?: JobEmbedding;
  readonly usage: HostedUsage[] = [];
  embedImages?: (images: Uint8Array[]) => Promise<Float32Array[]>;
  embedAudio?: (clips: Uint8Array[]) => Promise<Float32Array[]>;
  embedVideo?: (clips: Uint8Array[]) => Promise<Float32Array[]>;
  /** One page image per item. */
  embedDocuments?: (pages: Uint8Array[]) => Promise<Float32Array[]>;
  #key: string;
  #cloudflare?: RouteContext["cloudflare"];
  #contextTokens: number | undefined;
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
    const retention = options.retention ?? "zero";
    if (retention !== "zero" && retention !== "provider-terms") {
      throw new GroveIndexError("invalid_input", 'retention must be "zero" or "provider-terms"');
    }
    if (
      route !== "cloudflare" &&
      route !== "gateway" &&
      route !== "openrouter" &&
      retention !== "provider-terms"
    ) {
      throw new GroveIndexError(
        "invalid_input",
        `the ${route} route sends inputs under the caller's own ${route} account's retention terms; give retention: "provider-terms"`,
        { details: { option: "retention", route }, hint: 'retention: "provider-terms"' },
      );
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
    if (
      (options.dataCollection !== undefined || options.provider !== undefined) &&
      route !== "openrouter"
    ) {
      throw new GroveIndexError(
        "invalid_input",
        "dataCollection and provider apply to the openrouter route only",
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
    if (route === "cloudflare") {
      if (!known || options.baseUrl !== undefined) {
        throw new GroveIndexError(
          "invalid_input",
          "cloudflare requires a catalog model and its fixed API endpoint",
        );
      }
      this.#contextTokens = known.contextTokens;
      if (known.vendorPath !== undefined && retention !== "provider-terms") {
        throw new GroveIndexError(
          "invalid_input",
          `${vendor}/${model} on the cloudflare route runs at ${vendor} under its retention terms; give retention: "provider-terms"`,
          { details: { option: "retention", route }, hint: 'retention: "provider-terms"' },
        );
      }
      const rows = pricesFor(route, vendor, model);
      for (const input of options.inputs ?? known.inputs) {
        if (
          known.vendorPath === undefined &&
          !rows.some((r) => r.input === input && typeof r.usd === "number")
        ) {
          throw new GroveIndexError(
            "invalid_input",
            `${model} has no cloudflare price for ${input}`,
          );
        }
      }
      this.#cloudflare = cloudflareIds(options, options.env ?? process.env);
    }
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
    this.#options = route === "cloudflare" ? { ...options, key: { ...options.key } } : options;
    this.#factory = seam.factory;
    this.#seam = seam;
    this.#concurrency = ROUTES[route].concurrency;
    this.#limit = maxInputsFor(
      route,
      vendor,
      model,
      route === "openrouter"
        ? (options.provider ?? openrouterProvider(vendor, model, retention))
        : undefined,
    );
    this.id = `${route}/${vendor}/${model}`;
    this.revision = `${known?.version ?? model}+d${dimension}+${known?.dtype ?? "float32"}`;
    this.dimension = dimension;
    this.inputs = inputs.filter((i): i is EmbedderInput => i !== "document");
    this.hosted = {
      route,
      vendor,
      model,
      retention,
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
        submit: async (kind, media) => {
          const job = await this.#job((jobs) => jobs.submit(kind, media));
          operation()?.addHosted();
          return job;
        },
        poll: async (job): Promise<JobEmbeddingStatus> => {
          const r = await this.#job((jobs) => jobs.poll(job));
          if (r.status !== "ready") return r;
          return {
            status: "ready",
            segments: r.segments.map((s) => {
              return { ...s, vector: this.#vector(s.vector) };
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

  async embedTexts(texts: string[]): Promise<Float32Array[]> {
    // Workers AI can silently truncate. Check all texts before any concurrent batch spends.
    if (this.#contextTokens !== undefined && texts.length > 0) {
      const countTokens =
        this.countTokens ??
        (await import("./cloudflare-tokens.ts")).cloudflareTokenCounter(this.hosted.model);
      for (const text of texts) {
        const count = countTokens(text);
        if (!Number.isSafeInteger(count) || count < 0) {
          throw new GroveIndexError(
            "invalid_input",
            "countTokens must return a non-negative safe integer",
          );
        }
        if (count > this.#contextTokens) {
          throw new GroveIndexError("invalid_input", "Cloudflare input too long", {
            details: {
              contextTokens: this.#contextTokens,
              count,
              unit: "tokens",
            },
          });
        }
      }
    }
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
      operation()?.addHosted(cost.usd);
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
    const status = statusFrom(err);
    const where = { route: o.route, vendor: o.vendor, model: o.model };
    if (keyRejected(err)) {
      const vendorPath = catalogModel(o.route, o.vendor, o.model)?.vendorPath;
      // The SDK's own text names its default variable, not the caller's, so it is not passed on.
      const named =
        "keyEnv" in o.key ? `the key in ${o.key.keyEnv}` : `the AWS profile ${o.key.profile}`;
      return new GroveIndexError("credential_missing", `the ${o.route} route rejected ${named}`, {
        hint:
          "keyEnv" in o.key
            ? o.route === "cloudflare" && (status === 401 || vendorPath !== undefined)
              ? `set ${o.key.keyEnv} to a valid Cloudflare API token with the AI Gateway Run permission${vendorPath === undefined ? "" : `, and check the ${o.vendor} key stored in the gateway`}`
              : `set ${o.key.keyEnv} to a valid ${o.route} API key`
            : `refresh the credentials of the AWS profile ${o.key.profile}`,
        details: { ...where, ...o.key, ...(status === undefined ? {} : { status }) },
      });
    }
    const text = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
    return new GroveIndexError(
      "remote_failed",
      this.#scrub(`${o.route}/${o.vendor}/${o.model} failed: ${text}`),
      { details: { ...where, ...(status === undefined ? {} : { status }) } },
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

  /** Every vector of every route passes here. `null` would become a zero, which matches nothing. */
  #vector(got: ArrayLike<number>): Float32Array {
    this.#checkDimension(got.length);
    const vector = Float32Array.from(got, (n) => (typeof n === "number" ? n : Number.NaN));
    if (!vector.every(Number.isFinite))
      throw new GroveIndexError(
        "remote_failed",
        `${this.id} returned a vector that is not all numbers`,
      );
    return normalize(vector);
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

  /** How many of these items the next request takes, within the model's limits: at least one. */
  #first(items: Iterable<string | Uint8Array>): number {
    const most = REQUEST_TOKENS[this.hosted.vendor];
    let count = 0;
    let tokens = 0;
    for (const item of items) {
      if (count === this.#limit) break;
      if (most !== undefined) tokens += this.#mostTokens(item);
      if (count > 0 && tokens > (most ?? Infinity)) break;
      count++;
    }
    return count;
  }

  /** The tokens of an item by the caller's counter, or its bytes, which are never fewer. */
  #mostTokens(item: string | Uint8Array): number {
    const bytes = Buffer.byteLength(item);
    if (typeof item !== "string" || !this.countTokens) return bytes;
    const count = this.countTokens(item);
    return Number.isSafeInteger(count) && count >= 0 ? count : bytes;
  }

  /** What `textRequests` answers for this embedder. */
  textRequests(): TextRequests {
    return { atOnce: this.#concurrency, first: (texts) => this.#first(texts) };
  }

  async #embed(kind: HostedInput, items: (string | Uint8Array)[]): Promise<Float32Array[]> {
    const batches: (string | Uint8Array)[][] = [];
    for (let at = 0; at < items.length; at += batches.at(-1)!.length)
      batches.push(items.slice(at, at + this.#first(items.slice(at, at + this.#limit))));
    const results: Float32Array[][] = new Array(batches.length);
    let next = 0;
    let failed = false;
    let first: unknown;
    const worker = async () => {
      while (!failed && next < batches.length) {
        const at = next++;
        try {
          const batch = batches[at]!;
          const vectors = await this.#one(kind, batch);
          results[at] = vectors;
          await answered(batch, vectors).catch((err) => {
            throw new CallbackFailure(err);
          });
        } catch (err) {
          if (!failed) first = err;
          failed = true;
        }
      }
    };
    const workers = Math.min(this.#concurrency, batches.length);
    await Promise.all(Array.from({ length: workers }, worker));
    if (failed) {
      if (first instanceof CallbackFailure) throw first.cause;
      const limited = rateLimitedFrom(first);
      throw this.#scrubbed(limited ?? first);
    }
    return results.flat();
  }

  async #one(kind: HostedInput, batch: (string | Uint8Array)[]): Promise<Float32Array[]> {
    const client = await this.#connect();
    checkDeadline();
    const res = await client.embed(kind, batch);
    this.#requests++;
    operation()?.addHosted();
    const raw = Array.isArray(res) ? res : res.vectors;
    if (raw.length !== batch.length) {
      throw new GroveIndexError(
        "remote_failed",
        `${this.id} returned ${raw.length} vectors for ${batch.length} inputs`,
      );
    }
    const out = raw.map((v) => this.#vector(v));
    this.#recordUsage(kind, batch.length, Array.isArray(res) ? undefined : res.usage);
    return out;
  }

  #recordUsage(input: HostedInput, count: number, reported: RouteUsage | undefined): void {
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
      throw new CallbackFailure(err);
    }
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
      ...(this.#cloudflare && { cloudflare: this.#cloudflare }),
      vendor: o.vendor,
      model: o.model,
      dimension: this.dimension,
      retention: this.hosted.retention,
      baseUrl: o.baseUrl ?? defaultBaseURL(o.route, o.region),
      fetch: readFetch(o.fetch),
      record: this.#record,
      ...(this.#seam.recordCloudflare && { recordCloudflare: this.#seam.recordCloudflare }),
      inputs: this.inputs,
      ...(o.region === undefined ? {} : { region: o.region }),
      ...("profile" in o.key ? { profile: o.key.profile } : {}),
      ...(o.dataCollection === undefined ? {} : { dataCollection: o.dataCollection }),
      ...(o.provider === undefined ? {} : { provider: o.provider }),
      ...(this.#seam.requestHandler === undefined
        ? {}
        : { requestHandler: this.#seam.requestHandler }),
    });
  }
}

/** How a hosted embedder sends texts: how many requests at once, and how many texts in the next one. */
export interface TextRequests {
  atOnce: number;
  first(texts: Iterable<string>): number;
}

/** How this embedder sends texts, when it is a hosted one: `embedTexts` sends what `first` counts in one request. */
export function textRequests(embedder: Embedder): TextRequests | undefined {
  return embedder instanceof Hosted ? embedder.textRequests() : undefined;
}

/** Has a search's words embedded by a local copy of the hosted model, loaded on `warm` or first use. */
export function embedQueriesHere(
  embedder: Embedder,
  model: Pick<Required<Embedder>, "embedQueries" | "ready" | "warm">,
): void {
  if (embedder instanceof Hosted) Object.assign(embedder, model, { localQueries: true });
}

/** A hosted embedder: its key comes from the named environment variable, its client is built on first use. */
export function hostedEmbedder(options: HostedOptions): HostedEmbedder;
/** @internal */
export function hostedEmbedder(options: HostedOptions, seam?: HostedSeam): HostedEmbedder;
export function hostedEmbedder(options: HostedOptions, seam: HostedSeam = {}): HostedEmbedder {
  return new Hosted(options, seam);
}
