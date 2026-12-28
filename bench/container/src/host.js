/** The app of docs/deploy.md in a Worker with a cron trigger and a Durable Object of its own. */
import { DurableObject } from "cloudflare:workers";
import { groveIndex } from "@clockgrove/groveindex/cloudflare";
import app from "./index.ts";

export { GroveIndexRouter, GroveIndexServer } from "./server.js";

/** Counts the runs of the host's own cron trigger, and keeps when the first of any trigger was. */
export class Own extends DurableObject {
  add(own) {
    if (!this.first()) this.ctx.storage.kv.put("first", Date.now());
    if (own) this.ctx.storage.kv.put("runs", this.runs() + 1);
  }

  first() {
    return this.ctx.storage.kv.get("first");
  }

  runs() {
    return this.ctx.storage.kv.get("runs") ?? 0;
  }
}

export default {
  async scheduled(event, env, ctx) {
    await env.OWN.getByName("own").add(event.cron !== "* * * * *");
    await app.scheduled(event, env, ctx);
  },

  async fetch(request, env, ctx) {
    const { pathname } = new URL(request.url);
    if (!pathname.startsWith("/bench/")) return app.fetch(request, env, ctx);
    if (request.headers.get("authorization") !== `Bearer ${env.BENCH_KEY}`)
      return new Response(null, { status: 401 });
    const near = { locationHint: env.GROVEINDEX_SETTINGS.SERVER_LOCATION };
    // Only reads: asking which server serves would start one, and the cron trigger must do that.
    const route = await env.GROVEINDEX_ROUTER.getByName("router", near).route();
    const server = route && env.GROVEINDEX_SERVER.getByName(route.serving, near);
    if (pathname === "/bench/kill") await server.kill();
    return Response.json({
      firstCron: await env.OWN.getByName("own").first(),
      ownRuns: await env.OWN.getByName("own").runs(),
      route,
      deployment: await groveIndex(env).deployment(),
      server: await server?.state(),
    });
  },
};
