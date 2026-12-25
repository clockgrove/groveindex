/** The index's jobs and saves, opened once. */
import { checkDeadline } from "../deadline.ts";
import type { IngestJobAction, IngestJobStatus, IngestRequest } from "../contract/jobs.ts";
import { LanceStore } from "../lance-store.ts";
import type { FolderSaves, StepOptions } from "../step.ts";
import { type IndexState, invalid } from "./state.ts";
import { jobHost } from "./job-host.ts";
import { checkOwn } from "../own.ts";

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

export async function job(index: IndexState, id: string): Promise<IngestJobStatus> {
  return (await queue(index)).status(id);
}

export async function controlJob(
  index: IndexState,
  id: string,
  action: IngestJobAction,
): Promise<IngestJobStatus> {
  return (await queue(index)).control(id, action);
}

export async function queue(index: IndexState, options: StepOptions = {}): Promise<FolderSaves> {
  // A call that a close ends opens nothing.
  checkDeadline();
  if (options.blobs) checkOwn("blob source", options.blobs);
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
  return new (await import("../step.ts")).FolderSaves(jobHost(index, store), options);
}

export async function stopJobs(index: IndexState): Promise<void> {
  const { opened } = index;
  index.opened = undefined;
  await (await opened)?.stop();
}
