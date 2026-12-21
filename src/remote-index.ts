/** The remote backend of the index contract: a GroveIndex server reached by URL and API key. */
import { type ReadOptions, readOptions, withDeadline } from "./deadline.ts";
import type { FieldValue, FilterTerm } from "./store.ts";
import type { CollectionInfo } from "./collections.ts";
import {
  type DocumentSelector,
  type PatchResult,
  type GetRequest,
  type ListRequest,
  type ListResult,
  type StoredDocument,
  type Example,
  type FindQuery,
  type FindResult,
  fromBase64,
  type HeldViewsRequest,
  type HeldViewsResult,
  type Index,
  type IndexDescription,
  type IndexStatus,
  type IngestJobAction,
  type IngestJobStatus,
  type IngestRequest,
  type PendingResult,
  type PutDocument,
  type PutOptions,
  type PutResult,
  type StatusOptions,
  type RankRequest,
  type RankResult,
  type RemoveResult,
  type SyncContent,
  type SyncDocument,
  type SyncRequest,
  type SyncView,
  type SyncResult,
  sourceDocument,
} from "./contract.ts";
import { type Embedder, inputsOf } from "./embedder.ts";
import { GroveIndexError } from "./errors.ts";
import { modalityOf } from "./indexer.ts";
import { readPutFile } from "./push.ts";
import { documentText } from "./source.ts";
import {
  COLLECTIONS_PATH,
  DEFAULT_KEY_VARIABLE,
  isErrorCode,
  jobPath,
  type Operation,
  operationPath,
} from "./wire.ts";

function selection(selector: DocumentSelector) {
  return typeof selector === "string" || Array.isArray(selector)
    ? { ids: [selector].flat() }
    : selector;
}

export interface RemoteIndexOptions {
  /** The server's base URL. */
  url: string;
  /** The environment variable holding the API key. */
  keyVariable?: string;
  /** The served collection; "default" when absent. */
  collection?: string;
  /** When given, this caller embeds and sends vectors, never media; otherwise the server embeds. */
  embedder?: Embedder;
  /** Further spaces after `embedder`; with `embedder`, the caller's spaces must equal the server's. */
  spaces?: Embedder[];
  fetch?: typeof fetch;
}

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

export class RemoteIndex implements Index {
  private readonly url: string;
  private readonly key: string;
  private readonly collection: string;
  private readonly spaces: Embedder[];
  private readonly fetcher: typeof fetch;
  private description: Promise<IndexDescription> | undefined;

  private constructor(o: RemoteIndexOptions, key: string) {
    let end = o.url.length;
    while (end > 0 && o.url[end - 1] === "/") end--;
    this.url = o.url.slice(0, end);
    this.key = key;
    this.collection = o.collection ?? "default";
    this.spaces = o.embedder === undefined ? [] : [o.embedder, ...(o.spaces ?? [])];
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

  private call<T>(op: Operation, body: unknown): Promise<T> {
    return this.request<T>("POST", operationPath(this.collection, op), body);
  }

  private read<T>(op: Operation, options: ReadOptions): Promise<T> {
    return withDeadline(options, () => {
      const { signal, deadlineMs } = readOptions();
      const body = { ...options, signal: undefined, deadlineMs };
      return this.request<T>("POST", operationPath(this.collection, op), body, signal);
    });
  }

  warm(options: ReadOptions = {}): Promise<Record<string, never>> {
    return this.read("warm", options);
  }

  collections(options?: ReadOptions): Promise<CollectionInfo[]> {
    return withDeadline(options, async () => {
      const { signal, deadlineMs } = readOptions();
      const path = COLLECTIONS_PATH + (deadlineMs === undefined ? "" : `?deadlineMs=${deadlineMs}`);
      return (await this.request<{ collections: CollectionInfo[] }>("GET", path, undefined, signal))
        .collections;
    });
  }

  private async request<T>(
    method: "GET" | "POST",
    path: string,
    body?: unknown,
    signal?: AbortSignal,
  ): Promise<T> {
    const url = this.url + path;
    let response: Response;
    let text: string;
    try {
      response = await this.fetcher(url, {
        method,
        signal,
        headers: {
          authorization: `Bearer ${this.key}`,
          ...(method === "POST" && { "content-type": "application/json" }),
        },
        ...(method === "POST" && { body: JSON.stringify(body) }),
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

  async describe(options: ReadOptions = {}): Promise<IndexDescription> {
    return { ...(await this.read<IndexDescription>("describe", options)), backend: "remote" };
  }

  async status(options: StatusOptions = {}): Promise<IndexStatus> {
    return { ...(await this.read<IndexStatus>("status", options)), backend: "remote" };
  }

  async put(documents: PutDocument | PutDocument[], options: PutOptions = {}): Promise<PutResult> {
    const read = await Promise.all([documents].flat().map((d) => readPutFile(d)));
    return this.call("put", {
      documents: read,
      ...(options.client && { client: options.client }),
      ...(options.transcriber !== undefined && { transcriber: options.transcriber }),
    });
  }

  async submit(request: IngestRequest): Promise<IngestJobStatus> {
    const documents = await Promise.all(
      [request.documents].flat().map((d) => ("url" in d || "sha256" in d ? d : readPutFile(d))),
    );
    const { job } = await this.call<PutResult>("put", { ...request, documents, job: true });
    return this.job(job!);
  }

  job(id: string): Promise<IngestJobStatus> {
    return this.request("GET", jobPath(this.collection, id));
  }

  controlJob(id: string, action: IngestJobAction): Promise<IngestJobStatus> {
    return this.request("POST", jobPath(this.collection, id, action), {});
  }

  patch(selector: DocumentSelector, fields: Record<string, FieldValue>): Promise<PatchResult> {
    return this.call("patch", { ...selection(selector), fields });
  }

  remove(selector: DocumentSelector): Promise<RemoveResult> {
    return this.call("remove", selection(selector));
  }

  pending(request: SyncRequest & ReadOptions): Promise<PendingResult> {
    return this.read("pending", request);
  }

  heldViews(request: HeldViewsRequest): Promise<HeldViewsResult> {
    return this.read("held-views", request);
  }

  get(request: GetRequest): Promise<StoredDocument | null> {
    return this.read("get", request);
  }

  list(request: ListRequest = {}): Promise<ListResult> {
    return this.read("list", request);
  }

  async find(query: FindQuery): Promise<FindResult> {
    const result = await this.read<FindResult>("find", query);
    return {
      ...result,
      indexes: result.indexes.map((i) => ({ ...i, backend: "remote" })),
    };
  }

  findTogether(indexes: Index[], query: FindQuery): Promise<FindResult> | undefined {
    const collections: string[] = [];
    for (const index of indexes) {
      if (
        !(index instanceof RemoteIndex) ||
        index.url !== this.url ||
        index.key !== this.key ||
        index.fetcher !== this.fetcher
      )
        return undefined;
      collections.push(index.collection);
    }
    return this.find({ ...query, collections });
  }

  async exampleVector(
    example: Example,
    space?: string,
    options?: ReadOptions & { embedQuery?: boolean; filter?: FilterTerm[] },
  ): Promise<number[] | null> {
    const body = { ...options, example, space };
    return (await this.read<{ vector: number[] | null }>("example-vector", body)).vector;
  }

  rank(request: RankRequest): Promise<RankResult> {
    return this.read("rank", request);
  }

  async sync(request: SyncRequest): Promise<SyncResult> {
    const withContent = request.documents.filter((d) => d.content !== undefined);
    if (withContent.length === 0 && this.spaces.length === 0) {
      return this.call("sync", request);
    }
    return this.call("sync", await this.prepared(request, withContent));
  }

  private async held(
    documents: SyncDocument[],
  ): Promise<Record<"image" | "audio" | "video", Set<string>>> {
    const held = { image: new Set<string>(), audio: new Set<string>(), video: new Set<string>() };
    for (const kind of ["image", "audio", "video"] as const) {
      const hashes = [
        ...new Set(
          documents.flatMap((d) =>
            (d.content?.views ?? []).filter((v) => v[kind] !== undefined).map((v) => v.sha256),
          ),
        ),
      ];
      if (hashes.length > 0)
        held[kind] = new Set((await this.heldViews({ views: hashes, kind })).views);
    }
    return held;
  }

  private async prepared(request: SyncRequest, withContent: SyncDocument[]): Promise<SyncRequest> {
    const spaces = this.spaces;
    if (spaces.length === 0) {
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
                  views: d.content.views.map((v): SyncView => {
                    const { image, audio, video, ...rest } = v;
                    const keepImage = image !== undefined && !held.image.has(v.sha256);
                    const keepAudio = audio !== undefined && !held.audio.has(v.sha256);
                    const keepVideo = video !== undefined && !held.video.has(v.sha256);
                    return {
                      ...rest,
                      ...(keepImage && { image }),
                      ...(keepAudio && { audio }),
                      ...(keepVideo && { video }),
                    };
                  }),
                },
              },
        ),
      };
    }

    const served = await this.describeServer();
    const label = (xs: { id: string; revision: string }[]) =>
      xs.map((x) => `${x.id}@${x.revision}`).sort();
    if (JSON.stringify(label(served.spaces)) !== JSON.stringify(label(spaces))) {
      throw new GroveIndexError(
        "embedder_changed",
        `The remote index was built by ${label(served.spaces).join(", ")}, not ${label(spaces).join(", ")}.`,
        {
          details: {
            remote: served.spaces.map(({ id, revision }) => ({ id, revision })),
            local: spaces.map(({ id, revision }) => ({ id, revision })),
          },
        },
      );
    }
    const held = await this.held(withContent);

    const media = {
      image: new Map<string, string>(),
      audio: new Map<string, string>(),
      video: new Map<string, string>(),
    };
    const texts = new Set<string>();
    for (const d of withContent) {
      texts.add(documentText(sourceDocument(d), served.fields));
      for (const v of d.content?.views ?? []) {
        for (const kind of ["image", "audio", "video"] as const) {
          const bytes = v[kind];
          if (bytes !== undefined && !held[kind].has(v.sha256)) media[kind].set(v.sha256, bytes);
        }
        if (v.text !== undefined) texts.add(v.text);
      }
    }
    const vectorsBy = new Map<string, Map<string, number[]>>();
    const put = (space: Embedder, key: string, vecs: Float32Array[], keys: string[]) => {
      const mine = vectorsBy.get(space.id) ?? new Map<string, number[]>();
      keys.forEach((k, i) => mine.set(`${key}\0${k}`, Array.from(vecs[i] ?? [])));
      vectorsBy.set(space.id, mine);
    };
    for (const space of spaces) {
      const takes = inputsOf(space);
      const imageHashes = [...media.image.keys()];
      if (takes.includes("image") && imageHashes.length > 0) {
        const bytes = imageHashes.map((h) => fromBase64(media.image.get(h) as string));
        put(
          space,
          "image",
          await (space.embedImages as NonNullable<Embedder["embedImages"]>)(bytes),
          imageHashes,
        );
      }
      const audioHashes = [...media.audio.keys()];
      if (takes.includes("audio") && audioHashes.length > 0) {
        const bytes = audioHashes.map((h) => fromBase64(media.audio.get(h) as string));
        put(
          space,
          "audio",
          await (space.embedAudio as NonNullable<Embedder["embedAudio"]>)(bytes),
          audioHashes,
        );
      }
      const videoHashes = [...media.video.keys()];
      if (takes.includes("video") && videoHashes.length > 0) {
        const bytes = videoHashes.map((h) => fromBase64(media.video.get(h) as string));
        put(
          space,
          "video",
          await (space.embedVideo as NonNullable<Embedder["embedVideo"]>)(bytes),
          videoHashes,
        );
      }
      const all = [...texts];
      if (takes.includes("text") && all.length > 0) {
        put(space, "text", await space.embedTexts(all), all);
      }
    }
    const vectorFor = (space: Embedder, key: string, k: string) =>
      vectorsBy.get(space.id)?.get(`${key}\0${k}`);

    const documents = request.documents.map((d): SyncDocument => {
      if (d.content === undefined) return d;
      const text = documentText(sourceDocument(d), served.fields);
      const textVectors: Record<string, number[]> = {};
      for (const space of spaces) {
        const vec = vectorFor(space, "text", text);
        if (vec !== undefined) textVectors[space.id] = vec;
      }
      const content: SyncContent = {
        sha256: d.content.sha256,
        views: d.content.views.map((v): SyncView => {
          const { image: _image, audio: _audio, video: _video, vectors: _sent, ...rest } = v;
          const modality = modalityOf(v.kind);
          const vectors: Record<string, number[]> = {};
          for (const space of spaces) {
            const vec =
              modality === "text"
                ? v.text === undefined
                  ? undefined
                  : vectorFor(space, "text", v.text)
                : vectorFor(space, modality, v.sha256);
            if (vec !== undefined) vectors[space.id] = vec;
          }
          return Object.keys(vectors).length > 0 ? { ...rest, vectors } : rest;
        }),
        textVectors,
      };
      return { ...d, content };
    });
    return {
      ...request,
      documents,
      ...(withContent.length > 0 && {
        vectorsBy: spaces.map(({ id, revision }) => ({ id, revision })),
      }),
    };
  }
}
