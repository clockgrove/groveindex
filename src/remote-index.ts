/** The remote backend of the index contract: a GroveIndex server reached by URL and API key. */
import {
  type Example,
  type FindQuery,
  type FindResult,
  fromBase64,
  type HeldViewsRequest,
  type HeldViewsResult,
  type Index,
  type IndexDescription,
  type IndexStatus,
  type PendingResult,
  type RankRequest,
  type RankResult,
  type SyncContent,
  type SyncDocument,
  type SyncRequest,
  type SyncResult,
} from "./contract.ts";
import type { Embedder } from "./embedder.ts";
import { GroveIndexError } from "./errors.ts";
import { documentText, type SourceDocument } from "./source.ts";
import { DEFAULT_KEY_VARIABLE, isErrorCode, type Operation, operationPath } from "./wire.ts";

export interface RemoteIndexOptions {
  /** The server's base URL. */
  url: string;
  /** The environment variable holding the API key. */
  keyVariable?: string;
  /** The served collection; "default" when absent. */
  collection?: string;
  /** When given, this caller embeds and sends vectors, never media; otherwise the server embeds. */
  embedder?: Embedder;
  fetch?: typeof fetch;
}

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

export class RemoteIndex implements Index {
  private readonly url: string;
  private readonly key: string;
  private readonly collection: string;
  private readonly embedder: Embedder | undefined;
  private readonly fetcher: typeof fetch;
  private description: Promise<IndexDescription> | undefined;

  private constructor(o: RemoteIndexOptions, key: string) {
    this.url = o.url.replace(/\/+$/, "");
    this.key = key;
    this.collection = o.collection ?? "default";
    this.embedder = o.embedder;
    this.fetcher = o.fetch ?? globalThis.fetch;
  }

  static async open(o: RemoteIndexOptions): Promise<RemoteIndex> {
    const variable = o.keyVariable ?? DEFAULT_KEY_VARIABLE;
    const key = process.env[variable];
    if (key === undefined || key === "") {
      throw new GroveIndexError("invalid_input", "No API key for the remote index.", {
        hint: `Set the environment variable ${variable} to the server's API key.`,
        details: { keyVariable: variable },
      });
    }
    return new RemoteIndex(o, key);
  }

  private async call<T>(op: Operation, body: unknown): Promise<T> {
    const url = this.url + operationPath(this.collection, op);
    let response: Response;
    let text: string;
    try {
      response = await this.fetcher(url, {
        method: "POST",
        headers: { authorization: `Bearer ${this.key}`, "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      text = await response.text();
    } catch (cause) {
      throw new GroveIndexError(
        "remote_failed",
        `The remote index at ${url} could not be reached.`,
        {
          details: { url },
          cause,
        },
      );
    }
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch (cause) {
      throw new GroveIndexError(
        "remote_failed",
        `The remote index answered ${response.status} with something other than JSON.`,
        { details: { url, status: response.status }, cause },
      );
    }
    if (response.ok) return json as T;
    const error = isObject(json) ? json.error : undefined;
    if (isObject(error) && isErrorCode(error.code) && typeof error.message === "string") {
      throw new GroveIndexError(error.code, error.message, {
        ...(typeof error.hint === "string" && { hint: error.hint }),
        details: isObject(error.details) ? error.details : {},
      });
    }
    throw new GroveIndexError(
      "remote_failed",
      `The remote index answered ${response.status} without a GroveIndex error.`,
      { details: { url, status: response.status } },
    );
  }

  private describeServer(): Promise<IndexDescription> {
    this.description ??= this.call<IndexDescription>("describe", {});
    this.description.catch(() => {
      this.description = undefined;
    });
    return this.description;
  }

  async describe(): Promise<IndexDescription> {
    return { ...(await this.call<IndexDescription>("describe", {})), backend: "remote" };
  }

  async status(): Promise<IndexStatus> {
    return { ...(await this.call<IndexStatus>("status", {})), backend: "remote" };
  }

  pending(request: SyncRequest): Promise<PendingResult> {
    return this.call("pending", request);
  }

  heldViews(request: HeldViewsRequest): Promise<HeldViewsResult> {
    return this.call("held-views", request);
  }

  async find(query: FindQuery): Promise<FindResult> {
    const result = await this.call<FindResult>("find", query);
    return {
      ...result,
      indexes: result.indexes.map((i) => ({ ...i, backend: "remote" })),
    };
  }

  async exampleVector(example: Example): Promise<number[] | null> {
    return (await this.call<{ vector: number[] | null }>("example-vector", { example })).vector;
  }

  rank(request: RankRequest): Promise<RankResult> {
    return this.call("rank", request);
  }

  async sync(request: SyncRequest): Promise<SyncResult> {
    const withContent = request.documents.filter((d) => d.content !== undefined);
    if (withContent.length === 0 && this.embedder === undefined) {
      return this.call("sync", request);
    }
    return this.call("sync", await this.prepared(request, withContent));
  }

  private async held(documents: SyncDocument[]): Promise<Set<string>> {
    const hashes = [
      ...new Set(
        documents.flatMap((d) =>
          (d.content?.views ?? []).filter((v) => v.image !== undefined).map((v) => v.sha256),
        ),
      ),
    ];
    if (hashes.length === 0) return new Set();
    return new Set((await this.heldViews({ views: hashes })).views);
  }

  private async prepared(request: SyncRequest, withContent: SyncDocument[]): Promise<SyncRequest> {
    const embedder = this.embedder;
    if (embedder === undefined) {
      const held = await this.held(withContent);
      return {
        ...request,
        documents: request.documents.map((d) =>
          d.content === undefined
            ? d
            : {
                ...d,
                content: {
                  ...d.content,
                  views: d.content.views.map((v) => {
                    if (v.image === undefined || !held.has(v.sha256)) return v;
                    const { image: _image, ...rest } = v;
                    return rest;
                  }),
                },
              },
        ),
      };
    }

    const served = await this.describeServer();
    if (served.embedder.id !== embedder.id || served.embedder.revision !== embedder.revision) {
      throw new GroveIndexError(
        "embedder_changed",
        `The remote index was built by ${served.embedder.id}@${served.embedder.revision}, not ${embedder.id}@${embedder.revision}.`,
        {
          details: {
            remote: { id: served.embedder.id, revision: served.embedder.revision },
            local: { id: embedder.id, revision: embedder.revision },
          },
        },
      );
    }
    const held = await this.held(withContent);
    const toEmbed = new Map<string, string>();
    for (const d of withContent) {
      for (const v of d.content?.views ?? []) {
        if (v.image !== undefined && !held.has(v.sha256) && !toEmbed.has(v.sha256)) {
          toEmbed.set(v.sha256, v.image);
        }
      }
    }
    const hashes = [...toEmbed.keys()];
    const imageVectors =
      hashes.length === 0
        ? []
        : await embedder.embedImages(hashes.map((h) => fromBase64(toEmbed.get(h) as string)));
    const vectorOf = new Map(hashes.map((h, i) => [h, Array.from(imageVectors[i] ?? [])]));

    const texts = withContent.map((d) => {
      const doc: SourceDocument = {
        id: d.id,
        uri: d.uri,
        path: d.id,
        size: d.size,
        mtimeMs: d.mtimeMs,
        ...(d.text !== undefined && { text: d.text }),
        ...(d.fields !== undefined && { fields: d.fields }),
      };
      return documentText(doc, served.fields);
    });
    const textVectors = texts.length === 0 ? [] : await embedder.embedTexts(texts);
    const textVectorOf = new Map(
      withContent.map((d, i) => [d.id, Array.from(textVectors[i] ?? [])]),
    );

    const documents = request.documents.map((d): SyncDocument => {
      if (d.content === undefined) return d;
      const content: SyncContent = {
        sha256: d.content.sha256,
        views: d.content.views.map((v) => {
          if (v.image === undefined) return v;
          const vector = vectorOf.get(v.sha256);
          return vector === undefined
            ? { view: v.view, sha256: v.sha256 }
            : { view: v.view, sha256: v.sha256, vector };
        }),
        textVector: textVectorOf.get(d.id) as number[],
      };
      return { ...d, content };
    });
    return {
      ...request,
      documents,
      ...(withContent.length > 0 && {
        vectorsBy: { id: embedder.id, revision: embedder.revision },
      }),
    };
  }
}
