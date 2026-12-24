/** Whether Cloudflare starts an image that a later deploy no longer names. Removes all it makes. */
import { spawnSync } from "node:child_process";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

const root = join(import.meta.dirname, "../..");
const NAME = `groveindex-old-image-${process.env.GITHUB_RUN_ID}`;
const key = crypto.randomUUID();
const dir = await mkdtemp(join(tmpdir(), "old-image-"));
const wrangler = (...args: string[]) => {
  const { status, stdout, stderr } = spawnSync(
    process.execPath,
    [join(root, "deploy/cloudflare/node_modules/wrangler/bin/wrangler.js"), ...args],
    { cwd: dir, encoding: "utf8" },
  );
  if (status !== 0)
    throw new Error(`${stdout}\n${stderr}`.replaceAll(/[\w.-]+\.workers\.dev/g, "a Worker"));
  return stdout;
};
await writeFile(
  join(dir, "index.js"),
  `import { DurableObject } from "cloudflare:workers";
export class Slot extends DurableObject {
  async run(path) {
    const { container, storage } = this.ctx;
    if (path === "/start") {
      storage.kv.put("image", container.images.server);
      container.start({ image: container.images.server, enableInternet: false });
    }
    if (path === "/kill") container.signal(9);
    if (path === "/old") container.start({ image: storage.kv.get("image"), enableInternet: false });
    if (path === "/old") this.end = container.monitor().then(() => "ended", String);
    const same = storage.kv.get("image") === container.images.server;
    let says = "";
    if (container.running && path === "/look") {
      const p = await container.exec(["cat", "/version"]);
      says = new TextDecoder().decode((await p.output()).stdout).trim();
    }
    const end = await Promise.race([this.end, new Promise((r) => setTimeout(r, 200, ""))]);
    return { running: container.running, same, says, end };
  }
}
export default {
  async fetch(request, env) {
    if (request.headers.get("authorization") !== env.KEY) return new Response(null, { status: 401 });
    try {
      return Response.json(await env.SLOT.getByName("a", { locationHint: "wnam" }).run(new URL(request.url).pathname));
    } catch (error) {
      return new Response(String(error), { status: 500 });
    }
  },
};`,
);
await writeFile(
  join(dir, "wrangler.jsonc"),
  JSON.stringify({
    name: NAME,
    main: "index.js",
    compatibility_date: "2026-12-01",
    workers_dev: true,
    vars: { KEY: key },
    containers: [
      {
        class_name: "Slot",
        scheduling_policy: "durable_object",
        images: { server: { dockerfile: "./Dockerfile" } },
      },
    ],
    durable_objects: {
      bindings: [{ name: "SLOT", class_name: "Slot" }],
      code_update_strategy: { mode: "immediate" },
    },
    migrations: [{ tag: "v1", new_sqlite_classes: ["Slot"] }],
  }),
);
const deploy = async (version: string) => {
  await writeFile(
    join(dir, "Dockerfile"),
    `FROM alpine:3.22\nRUN echo ${version} > /version\nCMD ["sleep", "infinity"]\n`,
  );
  return /https:\/\/\S+\.workers\.dev/.exec(wrangler("deploy"))?.[0];
};
let url = "";
const ask = async (path: string) => {
  const answer = await fetch(url + path, { headers: { authorization: key } });
  const text = await answer.text();
  return answer.ok ? text : `${answer.status} ${text.slice(0, 300)}`;
};
const look = async (what: string, done: (said: string) => boolean) => {
  let said = "";
  for (let i = 0; i < 40; i++) {
    said = await ask("/look");
    if (done(said)) break;
    await sleep(3_000);
  }
  console.log(`${what}: ${said}`);
};
try {
  url = (await deploy("one"))!;
  await look("Deployed one", (s) => s.startsWith("{"));
  console.log(`Start: ${await ask("/start")}`);
  await look("Running", (s) => s.includes('"says":"one"'));
  await deploy("two");
  await look("Deployed two, not started", (s) => s.includes('"same":false'));
  console.log(`Kill: ${await ask("/kill")}`);
  await look("Killed", (s) => s.includes('"running":false'));
  console.log(`Start the old image: ${await ask("/old")}`);
  await look("The old image again", (s) => s.includes('"says":"one"') || s.includes("Error"));
} finally {
  const auth = { authorization: `Bearer ${process.env.CLOUDFLARE_API_TOKEN}` };
  const gone = await fetch(
    `https://api.cloudflare.com/client/v4/accounts/${process.env.CLOUDFLARE_ACCOUNT_ID}/workers/scripts/${NAME}?force=true`,
    { method: "DELETE", headers: auth },
  );
  console.log(`Worker removed: ${gone.status}`);
  const all = () => {
    const listed = wrangler("containers", "list", "--per-page", "100", "--json");
    const found: { id: string; name: string }[] = JSON.parse(listed.slice(listed.indexOf("[")));
    return found.filter((c) => c.name.startsWith(NAME));
  };
  for (const { id } of all()) wrangler("containers", "delete", id);
  await sleep(5_000);
  console.log(`Containers left of this run: ${all().length}`);
}
