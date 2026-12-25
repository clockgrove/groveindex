/** The HTTP routes of an index's snapshots: list them, take one, delete one. */
import type { Hono } from "hono";
import { z } from "zod";
import type { Backups } from "./backup.ts";
import { GroveIndexError } from "./errors.ts";
import { SNAPSHOTS_PATH } from "./routes.ts";

const DAY_MS = 24 * 60 * 60_000;
export const SNAPSHOT_SCHEMA = z.strictObject({
  keepDays: z
    .number()
    .positive()
    .max(36_500)
    .optional()
    .describe("How many days it is kept. The server's own setting when absent."),
});

// biome-ignore lint/suspicious/noExplicitAny: the variables of the server's own requests are not read here.
export function backupRoutes(app: Hono<any>, backups: () => Backups): void {
  app.get(SNAPSHOTS_PATH, async (c) => c.json(await backups().list()));
  app.post(SNAPSHOTS_PATH, async (c) => {
    const text = await c.req.text();
    let body: unknown;
    try {
      body = text ? JSON.parse(text) : {};
    } catch {}
    const asked = SNAPSHOT_SCHEMA.safeParse(body);
    if (!asked.success)
      throw new GroveIndexError("invalid_input", "The body takes keepDays, a number of days.");
    const { keepDays } = asked.data;
    const { id } = await backups().take(
      keepDays === undefined ? {} : { keepMs: keepDays * DAY_MS },
    );
    return c.json({ id }, 202);
  });
  app.delete(`${SNAPSHOTS_PATH}/:id`, async (c) => {
    const id = c.req.param("id");
    await backups().drop(id);
    return c.json({ id });
  });
}
