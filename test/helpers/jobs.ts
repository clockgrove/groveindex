import type { IngestRequest } from "../../src/contract/jobs.ts";
import type { IngestJobs } from "../../src/ingest-jobs.ts";
import type { FolderSaves } from "../../src/step.ts";

/** A job paused before any step of it: no step begins until the pause is in place. */
export const pausedJob = async (
  jobs: IngestJobs | FolderSaves,
  documents: IngestRequest["documents"],
) => {
  const paused = Promise.withResolvers<void>();
  // biome-ignore lint/suspicious/noExplicitAny: both kinds of jobs have a private `step`.
  const patched = jobs as any;
  const step = patched.step;
  patched.step = async (...args: unknown[]) => {
    await paused.promise;
    return step.apply(jobs, args);
  };
  try {
    const { job } = await jobs.submit({ documents });
    await jobs.control(job, "pause");
    return job;
  } finally {
    patched.step = step;
    paused.resolve();
  }
};
