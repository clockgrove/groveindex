/** The OpenAPI document of the `/v1` contract, generated from the schemas the server checks. */
import { RESTORE_SCHEMA, SNAPSHOT_SCHEMA } from "./backup-routes.ts";
import { z } from "zod";
import {
  ANSWERS,
  CAPABILITIES_ANSWER,
  COLLECTIONS_ANSWER,
  ERROR_ANSWER,
  JOB_ANSWER,
  QUEUED_ANSWERS,
  REINDEX_ANSWER,
  REINDEX_PLAN_ANSWER,
  RESTORE_ANSWER,
  SNAPSHOT_ANSWER,
  SNAPSHOTS_ANSWER,
  WRITTEN_ANSWERS,
} from "./answers.ts";
import {
  CAPABILITIES_PATH,
  COLLECTIONS_PATH,
  FIND_PATH,
  JOB_ACTIONS,
  OPENAPI_PATH,
  SNAPSHOTS_PATH,
  type Operation,
  OPERATIONS,
  REINDEX_ACTIONS,
  REINDEX_PATH,
} from "./routes.ts";
import type { ReindexAction } from "./contract/reindex.ts";
import { FIND_SCHEMA, REQUEST_SCHEMAS } from "./wire.ts";

const SUMMARIES: Record<Operation, string> = {
  warm: "Open the collection's tables and load its query models",
  describe: "What the collection is: its spaces, media, transcriber and fields",
  status: "The collection's state",
  sync: "List a source's documents, and send the content the answer asks for",
  pending: "What a sync would do and cost",
  "held-views": "Which view hashes the collection already holds",
  "held-documents": "Which document ids are indexed, and which wait to be",
  find: "Find documents by words, by examples or by filters",
  "example-vector": "The vector of an example in one space",
  outliers: "Order documents by distance from the rest",
  get: "Read one stored document",
  list: "Page through stored documents",
  media: "Read a document's media by its hash",
  put: "Index documents",
  patch: "Set declared fields on documents",
  remove: "Remove documents",
};

const REINDEX_SUMMARIES: Record<ReindexAction, string> = {
  start: "Build the index for the next embedders beside the one that searches read",
  switch: "Search the new table although some documents are missing from it",
  back: "Go back to the embedders from before the switch",
  finish: "Drop the table that searches no longer read",
};

type Json = Record<string, unknown>;

const title = (name: string) =>
  name
    .split("-")
    .map((word) => word[0]!.toUpperCase() + word.slice(1))
    .join("");

export function openApi(): Json {
  const schemas: Record<string, unknown> = {};
  // Read as input, an object admits the fields a later version adds.
  const ref = (name: string, schema: z.ZodType) => {
    const { $schema: _, ...json } = z.toJSONSchema(schema, { io: "input", unrepresentable: "any" });
    schemas[name] ??= json;
    return { $ref: `#/components/schemas/${name}` };
  };
  const json = (schema: Json) => ({ "application/json": { schema } });
  const error = { description: "A failure", content: json(ref("Error", ERROR_ANSWER)) };
  const operation = (operationId: string, summary: string, answer: Json, rest: Json = {}) => ({
    operationId,
    summary,
    ...rest,
    responses: { "200": { description: "The answer", content: answer }, default: error },
  });
  const body = (schema: Json) => ({ requestBody: { required: true, content: json(schema) } });
  const inPath = (name: string) => ({
    name,
    in: "path",
    required: true,
    schema: { type: "string" },
  });
  const deadline = {
    parameters: [
      {
        name: "deadlineMs",
        in: "query",
        description: "How long the server may take, in milliseconds.",
        schema: { type: "integer", minimum: 0 },
      },
    ],
  };

  const paths: Record<string, Json> = {
    [CAPABILITIES_PATH]: {
      get: operation(
        "capabilities",
        "The server's version and what it can do",
        json(ref("Capabilities", CAPABILITIES_ANSWER)),
        deadline,
      ),
    },
    [COLLECTIONS_PATH]: {
      get: operation(
        "collections",
        "The collections the credential may read",
        json(ref("Collections", COLLECTIONS_ANSWER)),
        deadline,
      ),
    },
    [OPENAPI_PATH]: {
      get: operation("openapi", "This document", json({ type: "object" })),
    },
    [SNAPSHOTS_PATH]: {
      get: operation(
        "snapshots",
        "The snapshots of the index",
        json(ref("Snapshots", SNAPSHOTS_ANSWER)),
      ),
      post: {
        operationId: "takeSnapshot",
        summary: "Take a snapshot of the index",
        requestBody: { content: json(ref("SnapshotRequest", SNAPSHOT_SCHEMA)) },
        responses: {
          "202": {
            description: "It is being taken; the list of snapshots has it once it is whole",
            content: json(ref("SnapshotTaken", SNAPSHOT_ANSWER)),
          },
          default: error,
        },
      },
    },
    [`${SNAPSHOTS_PATH}/{id}`]: {
      parameters: [inPath("id")],
      delete: operation(
        "deleteSnapshot",
        "Delete a snapshot",
        json(ref("SnapshotTaken", SNAPSHOT_ANSWER)),
      ),
    },
    [`${SNAPSHOTS_PATH}/{id}/restore`]: {
      parameters: [inPath("id")],
      post: {
        operationId: "restoreSnapshot",
        summary: "Set the index back to a snapshot, or to the newest one with the id `latest`",
        requestBody: { content: json(ref("RestoreRequest", RESTORE_SCHEMA)) },
        responses: {
          "202": {
            description:
              "The restore has begun. The server starts again when it is made, and its status then has it",
            content: json(ref("RestoreBegun", RESTORE_ANSWER)),
          },
          default: error,
        },
      },
    },
    [FIND_PATH]: {
      post: operation(
        "findCollections",
        "Find documents in several collections, ranked together",
        json(ref("FindAnswer", ANSWERS.find)),
        body(ref("FindCollectionsRequest", FIND_SCHEMA)),
      ),
    },
  };
  for (const op of OPERATIONS) {
    const queues = op === "put" || op === "sync";
    const answer =
      op === "media"
        ? { "application/octet-stream": { schema: {} } }
        : json(
            queues
              ? ref(`${title(op)}Written`, WRITTEN_ANSWERS[op])
              : ref(`${title(op)}Answer`, ANSWERS[op]),
          );
    const post = operation(
      op,
      SUMMARIES[op],
      answer,
      body(ref(`${title(op)}Request`, REQUEST_SCHEMAS[op])),
    ) as { responses: Record<string, unknown> };
    if (queues) {
      const { default: other, ...rest } = post.responses;
      post.responses = {
        ...rest,
        "202": {
          description: "The write is a job; wait for it",
          content: json(ref(`${title(op)}Queued`, QUEUED_ANSWERS[op])),
        },
        default: other,
      };
    }
    if (op === "remove") {
      const { default: other, ...rest } = post.responses;
      post.responses = {
        ...rest,
        "202": {
          description: "Removed, and not yet in the index's copy in a bucket; wait for `job`",
          content: answer,
        },
        default: other,
      };
    }
    paths[`/v1/collections/{collection}/${op}`] = { parameters: [inPath("collection")], post };
  }
  const status = json(ref("Job", JOB_ANSWER));
  for (const [suffix, root, parameters] of [
    ["", "/v1/jobs/{id}", [inPath("id")]],
    [
      "InCollection",
      "/v1/collections/{collection}/jobs/{id}",
      [inPath("collection"), inPath("id")],
    ],
  ] as const) {
    paths[root] = { parameters, get: operation(`job${suffix}`, "A job's state", status) };
    for (const action of JOB_ACTIONS)
      paths[`${root}/${action}`] = {
        parameters,
        post: operation(`${action}Job${suffix}`, `${title(action)} a job`, status),
      };
  }
  paths[REINDEX_PATH] = {
    get: operation(
      "reindex",
      "What a change of embedders takes, or how far it is",
      json(ref("ReindexPlan", REINDEX_PLAN_ANSWER)),
      deadline,
    ),
  };
  for (const action of REINDEX_ACTIONS)
    paths[`${REINDEX_PATH}/${action}`] = {
      post: operation(
        `${action}Reindex`,
        REINDEX_SUMMARIES[action],
        json(ref("Reindex", REINDEX_ANSWER)),
      ),
    };
  const held = json({
    type: "object",
    properties: { part: { type: "string" }, bytes: { type: "integer" } },
  });
  paths["/v1/collections/{collection}/parts/{part}"] = {
    parameters: [inPath("collection"), inPath("part")],
    get: operation("part", "Whether the server holds a part, and its length", held),
    put: operation(
      "putPart",
      "Send a part: raw bytes of media named by their sha256, ahead of the sync that names them",
      held,
      {
        requestBody: {
          required: true,
          content: { "application/octet-stream": { schema: { type: "string", format: "binary" } } },
        },
      },
    ),
  };
  return {
    openapi: "3.1.0",
    info: {
      title: "GroveIndex",
      version: "v1",
      description:
        "The HTTP contract of a GroveIndex server. Within v1, a request that works keeps working. Answers may gain fields, error codes, values in their sets of values (media kinds, signals, field types, retention kinds) and anchor shapes, so accept what you do not know. A job's outcome is the one closed set.",
      license: { name: "MIT", identifier: "MIT" },
    },
    security: [{ bearer: [] }],
    paths,
    components: {
      securitySchemes: {
        bearer: { type: "http", scheme: "bearer", description: "An API key or a signed token." },
      },
      schemas,
    },
  };
}
