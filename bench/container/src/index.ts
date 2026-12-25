/**
 * The bench's caller: a Worker that searches the deployed server as an app would, through
 * GroveIndex's client and with a token minted per search, and times each search.
 */
import type { GetRequest } from "../../../src/contract/documents.ts";
import type { Read } from "../lookups.ts";
import {
  type FindQuery,
  GroveIndexClient,
  GroveIndexError,
  mintToken,
} from "../../../src/client.ts";

export interface DriverEnv {
  /** The server's Worker. */
  API: { fetch: typeof fetch };
  /** The two Durable Objects that run its container, with what server.js adds to them. */
  GROVEINDEX_SERVER: {
    getByName(
      name: string,
      options: { locationHint: string },
    ): {
      state(): Promise<object>;
      machine(): Promise<string>;
      failures(): Promise<string>;
      work(): Promise<string>;
      files(): Promise<string>;
      kill(): Promise<void>;
      damage(): Promise<string>;
    };
  };
  /** The one that decides which of them serves. */
  GROVEINDEX_ROUTER: {
    getByName(
      name: string,
      options: { locationHint: string },
    ): { serving(): Promise<string>; route(): Promise<object | undefined>; lose(): Promise<void> };
  };
  /** The area the server is asked for in. */
  SERVER_LOCATION: string;
  /** The collection the server serves, when not the default one. */
  COLLECTION?: string;
  /** What the runner must send to use this Worker. */
  BENCH_KEY: string;
  SIGNING_KEY_ID: string;
  SIGNING_KEY: string;
  API_KEY: string;
  WRITE_KEY: string;
  METRICS_KEY: string;
}

export interface Timings {
  /** Milliseconds from the call to the client's answer, one per query. */
  ms: number[];
  /** The hits each query returned. */
  hits: number[];
  errors: string[];
}

/** Logs an error in the Worker, and names it for the runner. */
function describe(error: unknown): string {
  console.error(error);
  return error instanceof GroveIndexError ? `${error.code}: ${error.message}` : String(error);
}

const URL_BASE = "https://groveindex.internal";
export const THROUGH = "/through";
const reach =
  (env: DriverEnv): typeof fetch =>
  (input, init) =>
    env.API.fetch(input, init);

/** What a read returned: the ids of its documents. */
async function read(env: DriverEnv, { operation, request }: Read, retries: number) {
  const key = await mintToken({
    privateKey: env.SIGNING_KEY,
    keyId: env.SIGNING_KEY_ID,
    expiresAt: Math.floor(Date.now() / 1000) + 240,
  });
  const client = new GroveIndexClient({
    url: URL_BASE,
    collection: env.COLLECTION ?? "default",
    key,
    fetch: reach(env),
    retries,
  });
  if (operation === "find") return (await client.find(request)).hits.map(({ id }) => id);
  if (operation === "list") return (await client.list(request)).documents.map(({ id }) => id);
  const found = await client.get(request as GetRequest);
  return found ? [found.id] : [];
}

/** Runs the reads with `concurrency` of them under way at any time. */
async function timed(env: DriverEnv, reads: Read[], concurrency: number, retries: number) {
  const timings: Timings & { ids: string[][] } = { ms: [], hits: [], errors: [], ids: [] };
  const left = reads.entries();
  await Promise.all(
    Array.from({ length: concurrency }, async () => {
      for (const [at, one] of left) {
        const start = Date.now();
        try {
          const ids = await read(env, one, retries);
          timings.ms.push(Date.now() - start);
          timings.hits.push(ids.length);
          timings.ids[at] = ids;
        } catch (error) {
          timings.errors.push(`${describe(error)} ${await clocks(env)}`);
        }
      }
    }),
  );
  return timings;
}

/** How far the server's clock is from this one, as a token minted here is judged by it. */
async function clocks(env: DriverEnv): Promise<string> {
  const date = await probe(env, "/healthz").then(
    (r) => r.headers.get("date"),
    () => null,
  );
  return date
    ? `The server's clock is ${(Date.parse(date) - Date.now()) / 1000} s ahead.`
    : "The server's clock is unknown.";
}

/** The template's Worker asks for a key here too. */
const probe = (env: DriverEnv, path: string) =>
  env.API.fetch(URL_BASE + path, { headers: { authorization: `Bearer ${env.API_KEY}` } });

/** Calls `warm`, then waits until the server says it is ready. */
async function warm(env: DriverEnv) {
  const start = Date.now();
  const client = new GroveIndexClient({
    url: URL_BASE,
    collection: env.COLLECTION ?? "default",
    key: env.API_KEY,
    fetch: reach(env),
    retries: 20,
  });
  await client.warm();
  while (!(await probe(env, "/readyz")).ok) {
    if (Date.now() - start > 300_000) throw new Error("The server was not ready in 5 minutes.");
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return { ms: Date.now() - start };
}

/** Puts a note and a file, finds each by its words, and removes both. What fails is reported by name. */
async function put(env: DriverEnv): Promise<Record<string, string>> {
  const client = new GroveIndexClient({
    url: URL_BASE,
    collection: env.COLLECTION ?? "default",
    key: env.WRITE_KEY,
    fetch: reach(env),
  });
  const documents = {
    Markdown: { id: "bench-note", markdown: "# Harbour\n\nThe quillon ferry leaves at dusk." },
    CSV: {
      id: "bench-table",
      bytes: btoa("name,place\nquillon windmill,harbour\n"),
      mediaType: "text/csv",
    },
  };
  const results: Record<string, string> = {};
  for (const [kind, document] of Object.entries(documents)) {
    const start = Date.now();
    try {
      await client.put(document);
      const ms = Date.now() - start;
      const { hits } = await client.find({ words: "quillon", mode: "keyword" });
      results[kind] = hits.some((hit) => hit.id === document.id) ? `${ms} ms` : "not found";
    } catch (error) {
      results[kind] = describe(error);
    }
  }
  await client.remove(Object.values(documents).map(({ id }) => id));
  return results;
}

/** A put of one note, by the clock of the Worker that made it. */
export interface Added {
  /** When the put was sent. */
  began: number;
  /** Milliseconds until it was answered, or failed. */
  put: number;
  /** Milliseconds from the put to the first search that found the note. */
  found: number;
  /** The server's own account of the put. */
  timing: string | null;
}
/** One that failed has no `found`, and `saved` says whether that was only after the put. */
export type FailedAdd = Omit<Added, "found"> & { saved: boolean; error: string };

/** Puts one note and searches for it until it is found. A failure is answered with its times too. */
async function add(env: DriverEnv, id: string): Promise<Added | FailedAdd> {
  let timing: string | null = null;
  const client = new GroveIndexClient({
    url: URL_BASE,
    collection: env.COLLECTION ?? "default",
    key: env.WRITE_KEY,
    fetch: async (input, init) => {
      const answer = await reach(env)(input, init);
      timing = answer.headers.get("server-timing");
      return answer;
    },
  });
  const word = `quillon${id.replaceAll("-", "")}`;
  const began = Date.now();
  let save: Omit<Added, "found"> | undefined;
  try {
    await client.put({ id, markdown: `# Harbour\n\nThe ${word} ferry leaves at dusk.` });
    save = { began, put: Date.now() - began, timing };
    for (;;) {
      const { hits } = await client.find({ words: word, mode: "keyword" });
      const found = Date.now() - began;
      if (hits.some((hit) => hit.id === id)) return { ...save, found };
      if (found > 60_000) throw new Error("The note was not found in a minute.");
    }
  } catch (error) {
    const failed = save ?? { began, put: Date.now() - began, timing };
    return { ...failed, saved: save !== undefined, error: describe(error) };
  }
}

/** The first to name an object places it, so this asks as the template does. */
const near = (env: DriverEnv) => ({ locationHint: env.SERVER_LOCATION });
const routerOf = (env: DriverEnv) => env.GROVEINDEX_ROUTER.getByName("router", near(env));
const slotOf = (env: DriverEnv, slot: string) => env.GROVEINDEX_SERVER.getByName(slot, near(env));
/** The one that serves. */
const serverOf = async (env: DriverEnv) => slotOf(env, await routerOf(env).serving());

/** The container's state and what it, or Cloudflare for it, answers to a plain request. */
async function condition(env: DriverEnv): Promise<string> {
  const state = await serverOf(env)
    .then((server) => server.state())
    .then(JSON.stringify, () => "unknown");
  const answer = await probe(env, "/readyz").then(
    async (r) => `${r.status} ${(await r.text()).slice(0, 500)}`,
    () => "none",
  );
  return `Its container's state: ${state}. Its answer: ${answer}`;
}

export default {
  async fetch(request: Request, env: DriverEnv): Promise<Response> {
    if (request.headers.get("authorization") !== `Bearer ${env.BENCH_KEY}`)
      return new Response(null, { status: 401 });
    const { cf } = request as { cf?: { colo?: string } };
    const { pathname, search: query } = new URL(request.url);
    // The runner's own client reaches the server here, with the key it has for it.
    if (pathname.startsWith(THROUGH)) {
      const headers = new Headers(request.headers);
      headers.set("authorization", request.headers.get("x-authorization") ?? "");
      headers.delete("x-authorization");
      return env.API.fetch(`${URL_BASE}${pathname.slice(THROUGH.length)}${query}`, {
        method: request.method,
        headers,
        body: request.body,
      });
    }
    try {
      switch (pathname) {
        case "/kill":
          await (await serverOf(env)).kill();
          return Response.json({});
        case "/damage":
          return Response.json(await (await serverOf(env)).damage());
        case "/route":
          return Response.json((await routerOf(env).route()) ?? null);
        case "/lose":
          await routerOf(env)
            .lose()
            .catch(() => {});
          return Response.json({});
        case "/slot":
          return Response.json(
            await slotOf(env, ((await request.json()) as { slot: string }).slot).state(),
          );
        case "/state":
          // To ask which slot serves would start the server, which is for the cron trigger to do.
          if (!(await routerOf(env).route())) return Response.json({ running: false });
          return Response.json(await (await serverOf(env)).state());
        case "/machine":
          return Response.json(await (await serverOf(env)).machine());
        case "/failures":
          return Response.json(await (await serverOf(env)).failures());
        case "/work":
          return Response.json(await (await serverOf(env)).work());
        case "/files":
          return Response.json(await (await serverOf(env)).files());
        case "/warm":
          try {
            return Response.json(await warm(env));
          } catch (error) {
            return new Response(`The driver failed: ${describe(error)} ${await condition(env)}`, {
              status: 500,
            });
          }
        case "/put":
          return Response.json(await put(env));
        case "/add":
          return Response.json(await add(env, ((await request.json()) as { id: string }).id));
        case "/remove": {
          const client = new GroveIndexClient({
            url: URL_BASE,
            collection: env.COLLECTION ?? "default",
            key: env.WRITE_KEY,
            fetch: reach(env),
          });
          return Response.json(
            await client.remove(((await request.json()) as { ids: string[] }).ids),
          );
        }
        case "/metrics":
          return await env.API.fetch(`${URL_BASE}/metrics`, {
            headers: { authorization: `Bearer ${env.METRICS_KEY}` },
          });
        case "/find": {
          const { queries, concurrency, retries } = (await request.json()) as {
            queries: FindQuery[];
            concurrency: number;
            retries: number;
          };
          const reads = queries.map((request): Read => ({ operation: "find", request }));
          const { ids: _ids, ...timings } = await timed(env, reads, concurrency, retries);
          return Response.json({ colo: cf?.colo, ...timings });
        }
        case "/read": {
          const { reads, concurrency } = (await request.json()) as {
            reads: Read[];
            concurrency: number;
          };
          return Response.json(await timed(env, reads, concurrency, 0));
        }
      }
    } catch (error) {
      return new Response(`The driver failed: ${describe(error)}`, { status: 500 });
    }
    return new Response(null, { status: 404 });
  },
};
