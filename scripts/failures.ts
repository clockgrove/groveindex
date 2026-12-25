/**
 * A reporter for `node --test` that prints each failure as it happens. The usual one prints them at
 * the end, which a run that is cut off at its time limit never reaches.
 */
import type { TestEvent } from "node:test/reporters";
import { inspect } from "node:util";

export default async function* failures(source: AsyncIterable<TestEvent>) {
  for await (const event of source) {
    if (event.type !== "test:complete" || event.data.details.passed !== false) continue;
    const { error } = event.data.details;
    yield `\nFailed: ${event.data.name} (${event.data.file ?? "no file"})\n${inspect(error?.cause ?? error)}\n`;
  }
}
