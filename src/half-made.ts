import { FORMAT_TABLE } from "./index-format.ts";
import type { s3Root } from "./lease.ts";
import { listS3Objects } from "./s3-request.ts";

/**
 * Whether a bucket's table could not be opened because it has no first version yet. LanceDB writes a
 * file into a new table's folder before that version, so another process sees the folder first, and
 * a writer killed between the two leaves it like that. A table that has rows and no version is
 * damaged instead, except the format record, which is made with its one row.
 */
export async function halfMade(
  error: unknown,
  name: string,
  root: ReturnType<typeof s3Root>,
): Promise<boolean> {
  if (!(error instanceof Error)) return false;
  if (!/ was not found: Not found: \S*\/_versions\b/.test(error.message)) return false;
  if (name === FORMAT_TABLE) return true;
  for await (const _ of listS3Objects(root, `${name}.lance/data/`)) return false;
  return true;
}
