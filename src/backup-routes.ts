/** The HTTP routes of an index's snapshots: list them, take, restore or delete one. */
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

export const RESTORE_SCHEMA = z.strictObject({
  bringBack: z
    .boolean()
    .optional()
    .describe(
      "Whether documents that were removed since the snapshot come back. False when absent.",
    ),
});

async function bodyOf<T>(
  request: { text(): Promise<string> },
  schema: z.ZodType<T>,
  takes: string,
) {
  const text = await request.text();
  let body: unknown;
  try {
    body = text ? JSON.parse(text) : {};
  } catch {}
  const asked = schema.safeParse(body);
  if (!asked.success) throw new GroveIndexError("invalid_input", `The body takes ${takes}.`);
  return asked.data;
}

export function backupRoutes(
  // biome-ignore lint/suspicious/noExplicitAny: the variables of the server's own requests are not read here.
  app: Hono<any>,
  backups: () => Backups,
  restore: (id: string, bringBack: boolean) => Promise<{ id: string; snapshot: string }>,
): void {
  app.get(SNAPSHOTS_PATH, async (c) => c.json(await backups().list()));
  app.post(SNAPSHOTS_PATH, async (c) => {
    const { keepDays } = await bodyOf(c.req, SNAPSHOT_SCHEMA, "keepDays, a number of days");
    const { id } = await backups().take(
      keepDays === undefined ? {} : { keepMs: keepDays * DAY_MS },
    );
    return c.json({ id }, 202);
  });
  app.post(`${SNAPSHOTS_PATH}/:id/restore`, async (c) => {
    const { bringBack = false } = await bodyOf(c.req, RESTORE_SCHEMA, "bringBack, true or false");
    return c.json(await restore(c.req.param("id"), bringBack), 202);
  });
  app.delete(`${SNAPSHOTS_PATH}/:id`, async (c) => {
    const id = c.req.param("id");
    await backups().drop(id);
    return c.json({ id });
  });
}
