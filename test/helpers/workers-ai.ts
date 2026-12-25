import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import type { TestContext } from "node:test";
import { hostedEmbedder } from "../../src/hosted/embedder.ts";
import { ScriptedEmbedder } from "../../src/scripted.ts";
import recording from "../fixtures/hosted/cloudflare-recorded.json" with { type: "json" };

const MODEL = "bge-small-en-v1.5";
const DIMENSIONS = { "bge-small-en-v1.5": 384, "bge-base-en-v1.5": 768 };
type Model = keyof typeof DIMENSIONS;

export interface Reply {
  status: number;
  body?: unknown;
}
/** What Workers AI answered to an input it does not take. */
export const REFUSED: Reply = recording.replies["qwen-badinput"];
/** What it answers while it limits the rate. */
export const LIMITED: Reply = { status: 429, body: { success: false, errors: [], result: null } };

/** A server that speaks the API of Workers AI for its models that take 100 texts in one request. */
export async function workersAi(t: TestContext) {
  /** The texts of each request. */
  const requests: string[][] = [];
  /** What it answers in place of vectors; `drop` closes the connection. */
  const o: { answer: (texts: string[]) => Promise<Reply | "drop" | undefined> } = {
    answer: async () => undefined,
  };
  const server = createServer(async (request, response) => {
    let said = "";
    for await (const part of request) said += part;
    const { text: texts } = JSON.parse(said) as { text: string[] };
    requests.push(texts);
    const reply = await o.answer(texts);
    if (reply === "drop") return request.socket.destroy();
    const model = request.url!.split("/ai/run/@cf/baai/")[1] as Model;
    const wrong = texts.length > 100 || !(model in DIMENSIONS);
    const { status, body } = wrong ? REFUSED : (reply ?? { status: 200 });
    const words = new ScriptedEmbedder(DIMENSIONS[model]);
    const data = async () => (await words.embedTexts(texts)).map((vector) => [...vector]);
    response.writeHead(status, { "content-type": "application/json", "retry-after": "0" });
    response.end(JSON.stringify(body ?? { success: true, result: { data: await data() } }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return Object.assign(o, { requests, url });
}

/** The embedder of such a model, with its requests sent to `url`. */
export const workersAiEmbedder = (url: string, model: Model = MODEL) =>
  hostedEmbedder({
    route: "cloudflare",
    vendor: "baai",
    model,
    key: { keyEnv: "TOKEN" },
    env: { TOKEN: "a-token", CLOUDFLARE_ACCOUNT_ID: "acct", CLOUDFLARE_GATEWAY_ID: "gateway" },
    fetch: (to, init) => fetch(url + new URL(String(to)).pathname, init),
  });
