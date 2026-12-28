/**
 * Runs the server in a host app's own Worker, as docs/deploy.md says: its fragment of wrangler.jsonc
 * and its code as they are written there, with the packed package. `node bench/container/host.ts`
 * deploys that app under `BENCH_NAME`, checks it and removes it. `--dry-run` only type-checks it and
 * has wrangler build it. The slim image must be built (`node scripts/image.ts slim`).
 */
import assert from "node:assert/strict";
import { type ChildProcess, execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { appendFile, cp, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs, promisify } from "node:util";
import { GroveIndexClient } from "../../src/client.ts";
import { packageVersion } from "../../src/version.ts";
import type { Deployment } from "../../deploy/cloudflare/src/switch.ts";
import { type Route, type State, started } from "./awake.ts";
import {
  followed,
  images,
  newKey,
  PREFIX,
  redacted,
  remove,
  required,
  run,
  SERVER,
} from "./run.ts";
import { bucketAt } from "./soak.ts";

const root = join(import.meta.dirname, "../..");

type Json = Record<string, unknown>;

/** Adds a fragment to a configuration: lists grow, and objects are added to. */
export function merged(config: Json, fragment: Json): Json {
  const both = { ...config };
  for (const [key, value] of Object.entries(fragment)) {
    const had = both[key];
    if (Array.isArray(had) && Array.isArray(value)) both[key] = [...had, ...value];
    else if (had && typeof had === "object" && value && typeof value === "object")
      both[key] = merged(had as Json, value as Json);
    else both[key] = value;
  }
  return both;
}

/** What docs/deploy.md tells a host app to write, and the same app with its own names for some values. */
export async function documented() {
  const page = await readFile(join(root, "docs/deploy.md"), "utf8");
  const section = /^### In your own Worker$(.*?)^### /ms.exec(page)?.[1] ?? "";
  const blocks = (language: string) =>
    [...section.matchAll(new RegExp(`^( *)\`\`\`${language}\\n(.*?)^\\1\`\`\`$`, "gms"))].map(
      ([, indent, text]) => text!.replaceAll(new RegExp(`^${indent}`, "gm"), ""),
    );
  const [fragment] = blocks("jsonc");
  const [code, extended] = blocks("ts");
  const own = code!.replace("{ GroveIndexRouter, GroveIndexServer }", "{ GroveIndexRouter }");
  return { fragment: JSON.parse(fragment!) as Json, code: code!, extended: `${own}\n${extended}` };
}

/** An app with a cron trigger and a Durable Object of its own, and the server in it. */
export function hostConfig(fragment: Json, settings: Json): Json {
  return merged(
    merged(
      {
        name: SERVER,
        main: "src/host.js",
        // The least that docs/deploy.md names.
        compatibility_date: "2024-09-23",
        workers_dev: true,
        triggers: { crons: ["*/2 * * * *"] },
        durable_objects: { bindings: [{ name: "OWN", class_name: "Own" }] },
        migrations: [{ tag: "v1", new_sqlite_classes: ["Own"] }],
      },
      fragment,
    ),
    { vars: { GROVEINDEX_SETTINGS: settings } },
  );
}

async function main() {
  const { values } = parseArgs({
    options: { "dry-run": { type: "boolean", default: false }, out: { type: "string" } },
  });
  const say = async (line: string) => {
    console.log(line);
    if (values.out) await appendFile(values.out, `${line}\n`);
  };
  const dir = await mkdtemp(join(tmpdir(), "host-app-"));
  const wrangler = (args: string[]) =>
    run(dir, process.execPath, ["node_modules/wrangler/bin/wrangler.js", ...args]);
  const { fragment, code, extended } = await documented();

  run(root, "corepack", ["pnpm", "pack", "--pack-destination", dir]);
  const [tarball] = (await readdir(dir)).filter((name) => name.endsWith(".tgz"));
  const template = JSON.parse(await readFile(join(root, "deploy/cloudflare/package.json"), "utf8"));
  await writeFile(
    join(dir, "package.json"),
    JSON.stringify({
      private: true,
      type: "module",
      dependencies: { "@clockgrove/groveindex": `file:${tarball}` },
      devDependencies: template.devDependencies,
    }),
  );
  run(dir, "npm", ["install", "--ignore-scripts", "--no-audit", "--no-fund"]);
  await mkdir(join(dir, "src"));
  await writeFile(join(dir, "src/index.ts"), code);
  for (const file of ["host.js", "server.js", "ask.ts"])
    await cp(join(import.meta.dirname, "src", file), join(dir, "src", file));
  await mkdir(join(dir, "groveindex"));
  const dockerfile = join(dir, "groveindex/Dockerfile");
  await writeFile(dockerfile, `FROM ghcr.io/clockgrove/groveindex:${packageVersion}-slim\n`);
  const configure = (settings: Json) =>
    writeFile(join(dir, "wrangler.jsonc"), JSON.stringify(hostConfig(fragment, settings)));

  if (values["dry-run"]) {
    const names = "GROVEINDEX_CONFIG_JSON GROVEINDEX_API_KEY INDEX_ACCESS_KEY_ID";
    const secrets = [...names.split(" "), "INDEX_SECRET_ACCESS_KEY"].map((name) => `${name}=x\n`);
    await writeFile(join(dir, ".dev.vars"), secrets.join(""));
    await writeFile(
      join(dir, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: {
          target: "esnext",
          module: "preserve",
          moduleResolution: "bundler",
          lib: ["esnext"],
          types: ["./worker-configuration.d.ts"],
          strict: true,
          noEmit: true,
          skipLibCheck: true,
        },
        include: ["src/index.ts"],
      }),
    );
    const own = { ...fragment, version_metadata: { binding: "VERSION" } };
    for (const [app, bound] of [
      [code, fragment],
      [extended, own],
    ] as const) {
      await writeFile(join(dir, "src/index.ts"), app);
      await writeFile(join(dir, "wrangler.jsonc"), JSON.stringify(hostConfig(bound, {})));
      wrangler(["types"]);
      run(dir, join(root, "node_modules/.bin/tsc"), ["--project", "."]);
      wrangler(["deploy", "--dry-run"]);
    }
    await say(
      "The app of docs/deploy.md has its types, and wrangler builds it, also with values of its own.",
    );
    return rm(dir, { recursive: true, force: true });
  }

  const account = required("CLOUDFLARE_ACCOUNT_ID");
  const token = required("CLOUDFLARE_API_TOKEN");
  const bucket = required("BENCH_REMOTE_BUCKET");
  const endpoint = required("BENCH_REMOTE_ENDPOINT");
  const objects = bucketAt(PREFIX);
  await objects.empty();
  const writer = newKey("keys", "new", "--scope", "write");
  const benchKey = randomBytes(32).toString("hex");
  await writeFile(
    join(dir, "secrets.json"),
    JSON.stringify({
      GROVEINDEX_CONFIG_JSON: JSON.stringify({ keys: [writer.entry] }),
      GROVEINDEX_API_KEY: writer.secret,
      AWS_ACCESS_KEY_ID: required("AWS_ACCESS_KEY_ID"),
      AWS_SECRET_ACCESS_KEY: required("AWS_SECRET_ACCESS_KEY"),
      BENCH_KEY: benchKey,
    }),
    { mode: 0o600 },
  );
  /** Deploys as the page says, with these settings over its own. Gives the address and the deploy's id. */
  const deploy = async (path: string, embedder = "scripted") => {
    await configure({
      SERVER_SIZE: "standard-2",
      GROVEINDEX_EMBEDDER: embedder,
      GROVEINDEX_COPY: `s3://${bucket}/${PREFIX}/${path}`,
      GROVEINDEX_COPY_ENDPOINT: endpoint,
    });
    // Without blocking, as searches go on meanwhile.
    const args = ["node_modules/wrangler/bin/wrangler.js", "deploy", "--secrets-file"];
    const { stdout } = await promisify(execFile)(process.execPath, [...args, "secrets.json"], {
      cwd: dir,
      maxBuffer: 64 * 1024 * 1024,
    });
    return {
      url: /https:\/\/\S+\.workers\.dev/.exec(stdout)?.[0] ?? "",
      id: /^Current Version ID: (\S+)/m.exec(stdout)?.[1] ?? "",
    };
  };

  let tail: ChildProcess | undefined;
  try {
    const { url, id } = await deploy("index");
    tail = followed(dir);
    assert.ok(url, "The account has no workers.dev subdomain.");
    const bench = async (path: "state" | "kill") => {
      const answer = await fetch(`${url}/bench/${path}`, {
        headers: { authorization: `Bearer ${benchKey}` },
      });
      if (!answer.ok) throw new Error(`${path}: ${answer.status}`);
      return (await answer.json()) as {
        ownRuns: number;
        firstCron?: number;
        route?: Route;
        server?: State;
        deployment: Deployment;
      };
    };
    const search = async () => {
      const answer = await fetch(`${url}/search?words=quillon`);
      if (!answer.ok) throw new Error(`the app answered ${answer.status}`);
      return ((await answer.json()) as { hits: { id: string }[] }).hits
        .map(({ id }) => id)
        .filter((id) => id === "note"); // A search by meaning can find the other one too.
    };
    const until = async (what: string, done: () => Promise<boolean>, minutes: number) => {
      const start = Date.now();
      while (!(await done().catch(() => false))) {
        if (Date.now() - start > minutes * 60_000) throw new Error(`Not in time: ${what}`);
        await sleep(2_000);
      }
      return `${((Date.now() - start) / 1000).toFixed(0)} s`;
    };

    await started(async () => {
      const { server, firstCron = "none yet" } = await bench("state");
      return server ?? ({ running: false, firstCron } as unknown as State);
    }, say);
    const begun = await bench("state");
    const waited = begun.server!.at - begun.firstCron!;
    await say(
      `That was ${(waited / 1000).toFixed(1)} s after Cloudflare first ran a cron trigger of it.`,
    );
    assert.deepEqual(begun.deployment, { deploy: id, state: "serving" });
    /** What `deployment()` says of this deploy, one look a second, until it says one of these. */
    const told = async (deployed: string, ends: Deployment["state"][], minutes: number) => {
      const states: string[] = [];
      let last: Deployment | undefined;
      const took = await until(
        `deployment() says ${ends.join(" or ")} after ${states}`,
        async () => {
          last = (await bench("state")).deployment;
          const state = last.deploy === deployed ? last.state : "an earlier deploy";
          if (states.at(-1) !== state) states.push(state);
          return last.deploy === deployed && ends.includes(last.state);
        },
        minutes,
      );
      return { last: last!, line: `deployment() said ${states.join(", then ")}, after ${took}` };
    };
    const client = new GroveIndexClient({ url, key: writer.secret, retries: 10 });
    const warmed = async () => {
      await client.warm();
      return true;
    };
    await until("the server's first answer", warmed, 5);
    await client.put({ id: "note", markdown: "# Harbour\n\nThe quillon ferry leaves at dusk." });
    assert.deepEqual(await search(), ["note"]);
    await say("A note was put through /v1/, and the app's own route found it in the server.");
    assert.equal((await fetch(`${url}/v1/capabilities`)).status, 401);
    assert.equal((await fetch(`${url}/healthz`)).status, 404);
    await until("the app's own cron", async () => (await bench("state")).ownRuns > 0, 20);
    await say("The app's own cron trigger, its Durable Object and its other routes work too.");

    // As docs/deploy.md says, also for a file that the AWS CLI would copy in parts by itself.
    process.env.AWS_CONFIG_FILE = join(dir, "aws");
    run(dir, "aws", ["configure", "set", "default.s3.multipart_threshold", "5GB"]);
    const at = `s3://${bucket}/${PREFIX}`;
    const copy = (from = "index", to = "backup") =>
      run(dir, "aws", [
        ...["s3", "sync", `${at}/${from}`, `${at}/${to}`, "--delete"],
        ...["--endpoint-url", endpoint, "--region", "auto"],
      ]);
    await mkdir(join(dir, "large"));
    await writeFile(join(dir, "large/file"), Buffer.alloc(20 * 1024 * 1024));
    run(dir, "aws", [
      ...["s3", "cp", join(dir, "large/file"), `${at}/large/file`],
      ...["--endpoint-url", endpoint, "--region", "auto"],
    ]);
    assert.match(copy("large", "large-backup"), /copy: /);
    let copies = 1;
    assert.match(copy(), /copy: /);
    while (copy().trim()) if (++copies > 5) throw new Error("The server writes without a request.");
    await say(`The index was copied while its server ran. Copy ${copies + 1} had nothing to do.`);

    /** Kills the server, and waits for the start that nobody asks for. */
    const killed = async () => {
      const { server: old } = await bench("state");
      assert.equal(old!.restarts, 0);
      const start = Date.now();
      await bench("kill");
      let again = old!;
      const restarted = async () => {
        again = (await bench("state")).server!;
        return again.running && again.at > old!.at && again.restarts === 1;
      };
      await until("the start after a kill", restarted, 5);
      assert.deepEqual(await search(), ["note"]);
      const searched = Date.now() - start;
      // The process that answers got this number when it was started.
      assert.equal((await client.status()).server?.restarts, 1);
      const seconds = (ms: number) => `${(ms / 1000).toFixed(1)} s`;
      return `Its server had run since ${new Date(old!.at).toISOString()}. A new one started without a request at ${new Date(again.at).toISOString()}, answered a search ${seconds(searched)} after the kill, and says itself that it is restart 1.`;
    };
    await say(`Killed. ${await killed()}`);

    /** Deploys while searches go on, and waits until the new server is the only one. */
    const updated = async (what: string, path: string) => {
      const before = (await bench("state")).route!;
      let on = true;
      const seen = {
        searches: 0,
        slow: [] as { at: number; ms: number }[],
        failed: [] as string[],
      };
      const searching = (async () => {
        while (on) {
          const start = Date.now();
          try {
            assert.deepEqual(await search(), ["note"]);
            seen.searches++;
          } catch (error) {
            seen.failed.push(String(error));
          }
          seen.slow.push({ at: start, ms: Date.now() - start });
          await sleep(200);
        }
      })();
      let deployed = 0;
      try {
        const { id } = await deploy(path);
        deployed = Date.now();
        const { line } = await told(id, ["serving", "failed"], 10);
        await say(`${what}: ${line}.`);
        assert.equal((await bench("state")).deployment.state, "serving");
        const took = await until(
          "the update",
          async () => {
            const { route } = await bench("state");
            return route!.version !== before.version && !route!.update && !route!.stop;
          },
          10,
        );
        await sleep(10_000);
        await say(`${what}, ${took} after the deploy.`);
      } finally {
        on = false;
        await searching;
      }
      const slowest = seen.slow
        .sort((a, b) => b.ms - a.ms)
        .slice(0, 5)
        .map(({ at, ms }) => `${ms} ms (sent at ${((at - deployed) / 1000).toFixed(1)} s)`);
      await say(
        `Meanwhile: ${seen.searches} searches through the app, ${seen.failed.length} failed. The slowest, from the end of the deploy: ${slowest.join(", ")}.`,
      );
      assert.deepEqual(seen.failed, []);
      assert.notEqual((await bench("state")).route!.serving, before.serving);
    };

    // On the same index, the new server follows the old one and takes over from it.
    await appendFile(dockerfile, "LABEL bench=2\n");
    await updated("Updated to another image", "index");
    await client.put({ id: "later", markdown: "# Pier\n\nThe marrow lantern is lit." });
    const later = async () =>
      (await client.find({ words: "marrow", mode: "keyword" })).hits.map(({ id }) => id);
    assert.deepEqual(await later(), ["later"]);
    await say("The new server took the index over: it answered a save, and found it.");

    await updated("Moved to the backup", "backup");
    assert.deepEqual(await later(), []);
    await client.put({ id: "later", markdown: "# Pier\n\nThe marrow lantern is lit." });
    assert.deepEqual(await later(), ["later"]);
    await say("It has what was saved before the copy and nothing after, and takes saves.");

    const { route: kept } = await bench("state");
    const same = await deploy("backup");
    await say(`Deployed again without a change: ${(await told(same.id, ["serving"], 5)).line}.`);
    const broken = await deploy("backup", "no-such-embedder");
    const { last, line } = await told(broken.id, ["serving", "failed"], 15);
    await say(
      `Deployed with a setting that no server starts with: ${line}: ${JSON.stringify(last)}.`,
    );
    assert.equal(last.state, "failed");
    assert.deepEqual(await search(), ["note"]);
    const mended = await deploy("backup");
    await say(`Deployed the setting from before: ${(await told(mended.id, ["serving"], 5)).line}.`);
    assert.equal((await bench("state")).route!.serving, kept!.serving);

    const pushed = images(wrangler, SERVER);
    assert.equal(pushed.length, 2, "not one image for each of the two");
    wrangler(["containers", "images", "delete", pushed[0]!, "-y"]);
    await say(
      `The older image was deleted as the page says. Then the server was killed. ${await killed()}`,
    );
  } catch (error) {
    throw new Error(redacted(String((error as Error).stack ?? error)));
  } finally {
    tail?.kill();
    for (const failure of await remove(wrangler, { account, token })) {
      console.error(redacted(failure));
      process.exitCode = 1;
    }
    await objects.empty();
    await rm(dir, { recursive: true, force: true });
  }
}

if (import.meta.main) await main();
