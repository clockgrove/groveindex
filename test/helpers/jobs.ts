import type { IngestRequest } from "../../src/contract.ts";
import type { IngestJobs } from "../../src/ingest-jobs.ts";

/** A job paused before any step of it: no step begins until the pause is in place. */
export const pausedJob = async (jobs: IngestJobs, documents: IngestRequest["documents"]) => {
  const paused = Promise.withResolvers<void>();
  const step = jobs["step"];
  jobs["step"] = async (...args) => {
    await paused.promise;
    return step.apply(jobs, args);
  };
  try {
    const { job } = await jobs.submit({ documents });
    await jobs.control(job, "pause");
    return job;
  } finally {
    jobs["step"] = step;
    paused.resolve();
  }
};
