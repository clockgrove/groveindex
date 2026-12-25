/** The index's jobs and saves, opened once. */
import { checkDeadline } from "../deadline.ts";
import type { IngestJobAction, IngestJobStatus, IngestRequest } from "../contract/jobs.ts";
import { GroveIndexError } from "../errors.ts";
import { LanceStore } from "../lance-store.ts";
import type { FolderSaves, StepOptions } from "../step.ts";
import { type IndexState, invalid } from "./state.ts";
import { jobHost } from "./job-host.ts";

export async function folderSaves(index: IndexState): Promise<FolderSaves> {
  return queue(index);
}

export async function jobs(index: IndexState, options: StepOptions = {}): Promise<FolderSaves> {
  const jobs = await queue(index, options);
  jobs.start();
  return jobs;
}

export async function submit(index: IndexState, request: IngestRequest): Promise<IngestJobStatus> {
  return (await jobs(index)).submit(request);
}

/** A job of this collection. One of another is unknown here, as to a client: this index never does its work. */
async function ownJob(index: IndexState, id: string) {
  const saves = await queue(index);
  const status = await saves.status(id);
  if (status.collection !== index.collection)
    throw new GroveIndexError("not_found", "Unknown job.", {
      hint: `It is a job of the collection "${status.collection}": open that one.`,
    });
  return { saves, status };
}

/** Reads a job. One that still waits gets going with it, so who waits for its end sees it end. */
export async function job(
  index: IndexState,
  id: string,
  { start = true }: { start?: boolean } = {},
): Promise<IngestJobStatus> {
  const { saves, status } = await ownJob(index, id);
  if (start && status.outcome === "running") saves.start();
  return status;
}

export async function controlJob(
  index: IndexState,
  id: string,
  action: IngestJobAction,
): Promise<IngestJobStatus> {
  return (await ownJob(index, id)).saves.control(id, action);
}

export async function queue(index: IndexState, options: StepOptions = {}): Promise<FolderSaves> {
  // A call that a close ends opens nothing.
  checkDeadline();
  index.opened ??= openJobs(index, options);
  index.opened.catch(() => {
    index.opened = undefined;
  });
  return index.opened;
}

async function openJobs(index: IndexState, options: StepOptions): Promise<FolderSaves> {
  const { store } = index;
  if (index.o.readOnly) throw invalid("This index is read-only and never writes.");
  if (!(store instanceof LanceStore)) throw invalid("Ingest jobs need an index kept in a folder.");
  return new (await import("../step.ts")).FolderSaves(jobHost(index, store), {
    ...(index.blobs && { blobs: index.blobs }),
    ...options,
  });
}

export async function stopJobs(index: IndexState): Promise<void> {
  const { opened } = index;
  index.opened = undefined;
  await (await opened)?.stop();
}
