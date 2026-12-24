import { type GroveIndexBindings, groveIndex } from "./server.ts";

export { GroveIndexRouter, GroveIndexServer } from "./server.ts";

export default {
  scheduled: (_event, env) => groveIndex(env).scheduled(),
  fetch: (request, env) => groveIndex(env).fetch(request),
} satisfies ExportedHandler<GroveIndexBindings>;
