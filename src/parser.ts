/**
 * Where files reach GroveConvert. It reads them, or refuses them; nothing here or beyond tries another
 * way. A server reads and cuts pushed files, Markdown and canonical documents in the sandbox, under
 * its limits; inline texts and canonical documents fall back to this process only where the sandbox cannot
 * start. Outside a server only native OCR needs a separate process.
 */
import { extname } from "node:path";
import { processMemory } from "./memory.ts";
import { convertOcr } from "./ocr.ts";
import { sha256Hex } from "./source.ts";
import {
  convert,
  ConvertError,
  defaultLimits,
  defaultRegistry,
  archiveConverter,
  emailConverter,
  liteparseConverter,
  detectMediaType,
  estimate,
  mistralOcrConverter,
  visionConverter,
} from "@clockgrove/groveconvert";
import type {
  CanonicalDocument,
  Converter,
  ConverterInput,
  ConverterResult,
  DocumentWithAssets,
  Estimate,
  Hints,
  VisionRoute,
} from "@clockgrove/groveconvert";
import { GroveIndexError } from "./errors.ts";
import { checkCanonical } from "./canonical.ts";
import { checkText } from "./parser-work.ts";
import type { Cut } from "./cut.ts";
import type { Measure, ModelSpec, PassageModel } from "./passages.ts";
import {
  documentTimeout,
  inServer,
  neverStarted,
  nodeRuntime,
  nodeWorker,
  OpenSandbox,
  runSandbox,
  turn,
} from "./sandbox.ts";

let modules: ReturnType<typeof nodeRuntime> | undefined;
type Assets = [string, string][];
type SentCut = { views: Cut["views"]; pictures: (Cut["pictures"][number] | null)[] };
const receivedCut = ({ views, pictures }: SentCut): Cut => ({
  views,
  pictures: pictures.map((p) => p ?? undefined),
});
type Prepared = { mediaType: string; forecast?: Estimate };
type Hosted = { model: string; route?: VisionRoute };
type Extension = Pick<Converter, "id" | "revision" | "leavesMachine" | "retention" | "accepts">;
export type CutRequest = { removeSecrets?: boolean; id: string; model?: ModelSpec };
/** The most bytes the text of a document's file may take. */
export type TextLimit = { id: string; limit: number };
export type Request = { name: string } & (
  | { op: "detect"; hints?: Hints }
  | { op: "convert"; converter?: string; hints?: Hints; cut?: CutRequest; most?: TextLimit }
  | { op: "text"; converter: "text" | "markdown"; hints: Hints; cut?: CutRequest; most?: TextLimit }
  | { op: "markdown"; cut: CutRequest }
  | { op: "canonical"; cut: CutRequest }
  | { op: "estimate"; converter: string }
  | { op: "prepare"; extension: Extension; hosted?: Hosted }
  | {
      op: "finish";
      extension: Extension;
      forecast: Estimate;
      result: Omit<ConverterResult, "assetBytes">;
      assets: Assets;
    }
  | { op: "child"; hints?: Hints }
);
/** What the sandbox holds: these sources and packages, and the tokenizer's folder. */
export function runtime(tokenizer?: string) {
  modules ??= nodeRuntime(
    [
      "parser-worker",
      "parser-work",
      "remove-secrets",
      "secrets",
      "errors",
      "cut",
      "media-type",
      "passages",
      "canonical",
      "version",
    ],
    ["@clockgrove/groveconvert", "ajv", "ajv-formats", "@huggingface/tokenizers"],
  );
  if (tokenizer === undefined) return modules;
  return { ...modules, files: [...modules.files, [tokenizer, "/tokenizer"] as [string, string]] };
}
const WORKER = nodeWorker("parser-worker");
const ENV = nodeWorker.env;

/** How long a sandbox that has read texts stays open with nothing to do. A new one then takes its place. */
const IDLE_MS = 60_000;

/** The memory with which a server keeps a process for texts waiting. One holds half a gigabyte. */
const AHEAD_BYTES = 7e9;

type TextRequest = Extract<Request, { op: "text" | "markdown" | "canonical" }>;
/** Without a text, it only starts the process. */
type Question = { request: TextRequest; text?: string };
/** The open sandboxes for texts that share a tokenizer. */
class TextSandboxes {
  private free: { sandbox: OpenSandbox; idle?: NodeJS.Timeout } | undefined;
  /** How many are starting, or are with a text that took less than a start so far. */
  private quick = 0;
  /** Each is given a free sandbox, or nothing when it is to open one. */
  private readonly waiting: ((sandbox?: OpenSandbox) => void)[] = [];
  /** What it took to start the last one. */
  private startMs = 0;
  private readonly tokenizer: string | undefined;

  constructor(tokenizer?: string) {
    this.tokenizer = tokenizer;
  }

  /**
   * Asks a sandbox that stays open. A text takes far less than a new process, so one waits for its
   * turn, unless the text before it takes longer than a start. When a sandbox that has read other
   * texts fails, they may have used it up, so the text is tried once more in a new one, in the time
   * it has left.
   */
  async ask(question: Question) {
    const held = await this.next();
    const until = Date.now() + (documentTimeout() ?? 600_000);
    if (held)
      try {
        return await this.put(held, question, until);
      } catch (error) {
        if (Date.now() >= until) throw error;
        this.quick++;
        try {
          return await this.put(this.start(), question, until);
        } catch (retry) {
          // A failed replacement cannot undo the first sandbox's start.
          if (neverStarted(retry)) throw error;
          throw retry;
        }
      }
    return this.put(this.start(), question, until);
  }

  /** Starts one ahead for the next text, unless one is there. When it cannot start, that text says so. */
  async open({ model }: Omit<CutRequest, "id">) {
    if (this.free || this.quick || processMemory() < AHEAD_BYTES) return;
    this.quick++;
    const request = { op: "markdown", name: "", cut: { id: "", ...(model && { model }) } } as const;
    await this.put(this.start(), { request }, Date.now() + 600_000).catch(() => {});
  }

  private start() {
    return new OpenSandbox(process.execPath, [...WORKER, "texts"], {
      runtime: runtime(this.tokenizer),
      env: ENV,
    });
  }

  private async next(): Promise<OpenSandbox | undefined> {
    const { free } = this;
    if (free) {
      this.free = undefined;
      clearTimeout(free.idle);
    }
    if (this.quick && !free) return new Promise((resolve) => this.waiting.push(resolve));
    this.quick++;
    return free?.sandbox.closed ? undefined : free?.sandbox;
  }

  /** Gives the next text its turn. */
  private wake(sandbox?: OpenSandbox) {
    const next = this.waiting.shift();
    if (!next) return false;
    this.quick++;
    next(sandbox);
    return true;
  }

  private async put(sandbox: OpenSandbox, question: Question, until: number) {
    let quick = true;
    const slow = () => {
      quick = false;
      if (!--this.quick) this.wake();
    };
    let timer: NodeJS.Timeout | undefined;
    try {
      if (!sandbox.answered) {
        // Without a text, so that this is the time of a start alone. No text is Markdown, but no document.
        const began = performance.now();
        const request = { op: "markdown", name: "", cut: question.request.cut ?? { id: "" } };
        await sandbox.ask({ request, text: "" }, until - Date.now());
        this.startMs = performance.now() - began;
      }
      if (question.text === undefined) return;
      timer = setTimeout(slow, this.startMs);
      return await sandbox.ask(question, until - Date.now());
    } finally {
      clearTimeout(timer);
      if (quick) this.quick--;
      this.release(sandbox, question);
    }
  }

  private release(sandbox: OpenSandbox, { request, text }: Question) {
    if (sandbox.closed) {
      if (!this.quick) this.wake();
      return;
    }
    if (this.wake(sandbox)) return;
    if (this.free) return sandbox.close();
    // One that has read nothing waits as long as it takes.
    if (text === undefined) {
      this.free = { sandbox };
      return;
    }
    const idle = setTimeout(() => {
      this.free = undefined;
      sandbox.close();
      void this.open(request.cut ?? {});
    }, IDLE_MS).unref();
    this.free = { sandbox, idle };
  }
}

const texts = new Map<string | undefined, TextSandboxes>();
function textsWith(tokenizer?: string): TextSandboxes {
  const known = texts.get(tokenizer);
  if (known) return known;
  const opened = new TextSandboxes(tokenizer);
  texts.set(tokenizer, opened);
  return opened;
}

async function askOnce(bytes: Uint8Array, request: Request, tokenizer?: string): Promise<string> {
  const { stdout, stderr, code } = await runSandbox(process.execPath, WORKER, {
    input: bytes,
    stdin: Buffer.from(JSON.stringify(request)),
    timeoutMs: documentTimeout(),
    runtime: runtime(tokenizer),
    env: ENV,
    // The time of a hosted conversion already runs at these two steps.
    now: request.op === "finish" || request.op === "child",
  });
  if (code !== 0) throw new Error(stderr);
  return Buffer.from(stdout).toString();
}

async function parse<T>(bytes: Uint8Array, request: Request, tokenizer?: string): Promise<T> {
  try {
    // Only inline bytes with a fixed text converter can share. A hint alone permits detection.
    const text = request.op === "text" || request.op === "markdown" || request.op === "canonical";
    const reply = (
      text
        ? await textsWith(tokenizer).ask({
            request,
            text: Buffer.from(bytes).toString(request.op === "text" ? "base64" : "utf8"),
          })
        : JSON.parse(await askOnce(bytes, request, tokenizer))
    ) as { value: T; error?: { kind: string; code: never; message: string; details: never } };
    if (reply.error) {
      const { kind, code, message, details } = reply.error;
      if (kind === "convert") throw new ConvertError(code, message, details);
      if (kind === "index") throw new GroveIndexError(code, message, { details });
      throw new Error(message);
    }
    if (!("value" in reply)) throw new Error("Missing parser response");
    return reply.value;
  } catch (cause) {
    if (cause instanceof ConvertError || cause instanceof GroveIndexError) throw cause;
    throw new GroveIndexError("decode_failed", "Conversion sandbox failed", { cause });
  }
}
const builtins = defaultRegistry().list();
const embeddedTypes = new Set([...emailConverter.accepts, ...archiveConverter.accepts]);
// GroveConvert shares one accepts array per hosted factory, even for custom IDs.
const mistral = mistralOcrConverter({ retention: "provider-terms", keyEnv: "UNUSED" });
const vision = visionConverter({ keyEnv: "UNUSED", route: "openrouter", model: "unused" });

function hostedEstimator(c: Converter): Hosted | undefined {
  const model = c.options?.model;
  if (typeof model !== "string") return;
  if (c.accepts === mistral.accepts) return { model };
  const route = c.options?.route;
  if (c.accepts === vision.accepts && (route === "openrouter" || route === "vercel-ai-gateway"))
    return { model, route };
}

async function injected<T>(
  bytes: Uint8Array,
  name: string,
  c: Converter,
  finish: (input: ConverterInput, forecast: Estimate, extension: Extension) => Promise<T>,
  keepAssets = false,
) {
  const { id, revision, leavesMachine, retention, accepts } = c;
  const extension = { id, revision, leavesMachine, retention, accepts };
  const prepared = await parse<Prepared>(bytes, {
    op: "prepare",
    name,
    extension,
    hosted: hostedEstimator(c),
  });
  const input: ConverterInput = {
    bytes: new Uint8Array(bytes),
    name,
    mediaType: prepared.mediaType,
    hints: {},
    depth: 0,
    limits: { ...defaultLimits },
  };
  if (keepAssets) input.keepAssets = true;
  const { timeoutMs } = defaultLimits;
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () =>
        reject(
          new ConvertError("input_refused", `Conversion took longer than ${timeoutMs} ms`, {
            limit: "timeoutMs",
          }),
        ),
      timeoutMs,
    );
  });
  try {
    const forecast = prepared.forecast ?? (await Promise.race([c.estimate(input), timeout]));
    return await Promise.race([finish(input, forecast, extension), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

function estimateInSandbox(bytes: Uint8Array, name: string, converter: Converter) {
  if (!builtins.includes(converter))
    return injected(bytes, name, converter, async (_, forecast) => forecast);
  return parse<Estimate>(bytes, {
    op: "estimate",
    name,
    converter: converter.id,
  });
}
async function convertInSandbox(
  bytes: Uint8Array,
  name: string,
  { converter, hints }: { converter?: Converter; hints?: Hints } = {},
): Promise<DocumentWithAssets> {
  if (converter === undefined || builtins.includes(converter))
    return documentInSandbox(bytes, {
      op: "convert",
      name,
      ...(converter && { converter: converter.id }),
      ...(hints && { hints }),
    });
  return injected(
    bytes,
    name,
    converter,
    async (input, forecast, extension) => {
      if (forecast.pagesExact && forecast.pages > defaultLimits.maxPages)
        throw new ConvertError("input_refused", "Too many pages", { limit: "maxPages" });
      if (converter.accepts === vision.accepts && input.mediaType === "application/pdf")
        throw new ConvertError(
          "unavailable",
          "Vision cannot render PDF pages separately from the vendor call",
        );
      const retained = new Map<string, Uint8Array>();
      let total = 0;
      function retain(assets: Map<string, Uint8Array>) {
        for (const [hash, data] of assets) {
          if (retained.has(hash)) continue;
          total += data.byteLength;
          if (total > defaultLimits.maxInflatedBytes)
            throw new ConvertError("input_refused", "Combined assets exceed the conversion limit", {
              limit: "maxInflatedBytes",
            });
          retained.set(hash, data);
        }
      }
      input.convertChild = async (child) => {
        const converted = await documentInSandbox(child.bytes, {
          op: "child",
          name: child.name ?? "",
          hints: child.hints,
        });
        retain(converted.assets);
        return converted.document;
      };
      const { assetBytes, ...result } = await converter.convert(input);
      const assets: Assets = Array.from(assetBytes ?? [], ([hash, data]) => [
        hash,
        Buffer.from(data).toString("base64"),
      ]);
      const done = await documentInSandbox(bytes, {
        op: "finish",
        name,
        extension,
        forecast,
        result,
        assets,
      });
      retain(done.assets);
      return { document: done.document, assets: retained };
    },
    true,
  );
}
async function documentInSandbox(
  bytes: Uint8Array,
  request: Request,
  tokenizer?: string,
): Promise<DocumentWithAssets & { cut?: Cut }> {
  const { document, assets, cut } = await parse<{
    document: CanonicalDocument;
    assets: Assets;
    cut?: SentCut;
  }>(bytes, request, tokenizer);
  const result = new Map<string, Uint8Array>();
  for (const [hash, encoded] of assets) {
    const data = Buffer.from(encoded, "base64");
    if (sha256Hex(data) !== hash)
      throw new GroveIndexError("decode_failed", "Invalid conversion asset");
    result.set(hash, data);
  }
  return { document, assets: result, ...(cut && { cut: receivedCut(cut) }) };
}

/** The media type of a file's bytes; the name decides only among text formats. */
export function detectFile(bytes: Uint8Array, name: string, hints?: Hints): Promise<string> {
  return inServer()
    ? parse<string>(bytes, { op: "detect", name, hints })
    : detectMediaType(bytes, name, hints);
}

/** What converting a file with this converter takes, without converting it. */
export function estimateFile(
  bytes: Uint8Array,
  name: string,
  converter: Converter,
): Promise<Estimate> {
  return inServer()
    ? estimateInSandbox(bytes, name, converter)
    : estimate(bytes, { name, converter: converter.id, converters: extra(converter) });
}

/** A file's bytes as a canonical document, by `converter` or GroveConvert's own choice. */
export async function convertFile(
  bytes: Uint8Array,
  { name = "", hints, converter }: { name?: string; hints?: Hints; converter?: Converter } = {},
): Promise<DocumentWithAssets> {
  if (inServer()) return convertInSandbox(bytes, name, { converter, hints });
  // Mail and archives run the same OCR pipeline recursively on their children.
  if (
    (!converter && embeddedTypes.has(await detectMediaType(bytes, name, hints))) ||
    converter === liteparseConverter ||
    converter === emailConverter ||
    converter === archiveConverter
  )
    return convertOcr({ bytes, name, hints, converter: converter?.id });
  return convert(bytes, {
    name,
    assets: true,
    ...(hints && { hints }),
    ...(converter && { converter: converter.id, converters: extra(converter) }),
  });
}

/**
 * Markdown a caller sends as text, read in this process by GroveConvert's Markdown converter in a
 * worker thread with limits. A server reads it in the sandbox (see `readDocument`) and comes here
 * only where the sandbox cannot start, so that it still takes notes.
 */
export const convertMarkdown = (markdown: string): Promise<DocumentWithAssets> =>
  convert(new Uint8Array(Buffer.from(markdown, "utf8")), {
    assets: true,
    converter: "markdown",
    hints: { mediaType: "text/markdown", encoding: "utf-8" },
  });

const extra = (c: Converter): Converter[] => (builtins.includes(c) ? [] : [c]);

export type PushedBody =
  | { markdown: string }
  | { canonical: unknown }
  | { bytes: Uint8Array; hints: Hints; converter?: "text" | "markdown" };

/** What the sandbox is asked to cut with, and the folder of the model's tokenizer. */
function cutting(id: string, model?: PassageModel): { cut: CutRequest; tokenizer?: string } {
  const measure: Measure | undefined = model?.measure;
  if (!model || !measure) return { cut: { id } };
  const { window, prefix } = model;
  const local = typeof measure === "object";
  const spec: ModelSpec = {
    window,
    ...(prefix !== undefined && { prefix }),
    measure: local ? { tokenizer: "/tokenizer" } : measure,
  };
  return { cut: { id, model: spec }, ...(local && { tokenizer: measure.tokenizer }) };
}

/** Starts the process in which a server reads texts, so that its next text does not wait for one. */
export async function openForTexts(model?: PassageModel): Promise<void> {
  if (!inServer() || (model && !model.measure)) return;
  const { cut, tokenizer } = cutting("", model);
  await textsWith(tokenizer).open(cut);
}

/**
 * A pushed document read and cut into passages. A server does both in the sandbox, under its limits,
 * loading the model's tokenizer there; inline texts and canonical documents fall back to this process
 * only when the sandbox never started. Files and other formats always require the sandbox.
 * Outside a server, or with a model that cannot be rebuilt in the sandbox, no cut is returned.
 * A server refuses a file whose text takes more than `limit` bytes, as it does a text sent so.
 */
export async function readDocument(
  body: PushedBody,
  id: string,
  model?: PassageModel,
  limit?: number,
  removeSecrets = false,
): Promise<{ document: CanonicalDocument; assets: Map<string, Uint8Array>; cut?: Cut }> {
  // Each one converted in this process has a worker thread of its own: they take turns as the
  // files do. A server converts a file in its sandbox, which takes its turn there.
  const inProcess = async () => {
    if ("markdown" in body) return turn(() => convertMarkdown(body.markdown));
    if ("canonical" in body)
      return {
        document: checkCanonical(id, body.canonical),
        assets: new Map<string, Uint8Array>(),
      };
    return turn(() =>
      convert(body.bytes, { assets: true, hints: body.hints, converter: body.converter }),
    );
  };
  if (!inServer()) return inProcess();
  const known = !model || model.measure !== undefined;
  const { cut, tokenizer } = known ? cutting(id, model) : {};
  if (cut && removeSecrets) cut.removeSecrets = true;
  try {
    if ("bytes" in body)
      return await documentInSandbox(
        body.bytes,
        {
          ...(body.converter
            ? { op: "text" as const, converter: body.converter }
            : { op: "convert" as const }),
          name: "",
          hints: body.hints,
          cut,
          ...(limit !== undefined && { most: { id, limit } }),
        },
        tokenizer,
      );
    if (!cut) return inProcess();
    if ("markdown" in body)
      return await documentInSandbox(
        new Uint8Array(Buffer.from(body.markdown, "utf8")),
        { op: "markdown", name: "", cut },
        tokenizer,
      );
    const { cut: made } = await parse<{ cut: SentCut }>(
      new Uint8Array(Buffer.from(JSON.stringify(body.canonical), "utf8")),
      { op: "canonical", name: "", cut },
      tokenizer,
    );
    return {
      document: body.canonical as CanonicalDocument,
      assets: new Map(),
      cut: receivedCut(made),
    };
  } catch (error) {
    if (!neverStarted(error)) throw error;
    // Only inline text has a fixed converter. A media type hint can still lead to detection.
    if ("bytes" in body && !body.converter) throw error;
    const result = await inProcess();
    if ("bytes" in body && limit !== undefined) checkText(result.document, { id, limit });
    return result;
  }
}
