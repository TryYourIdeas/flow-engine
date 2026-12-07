export const LIFECYCLE_JOB_TYPES = ['publish', 'retire', 'cleanup'] as const;
export type LifecycleJobType = (typeof LIFECYCLE_JOB_TYPES)[number];

export const JOB_TYPES = ['run', 'resume', ...LIFECYCLE_JOB_TYPES] as const;
export type JobType = (typeof JOB_TYPES)[number];

/** `flow_jobs.input` of every lifecycle job, as written by home. */
export interface LifecycleJobInput {
  graphId: string;
  version: number;
}

export interface ClaimedJob {
  id: string;
  type: JobType;
  schemaName: string;
  graphId: string;
  userId: string;
  runId: string | null;
  /** Failed attempts so far; only lifecycle jobs are retried, so 0 for runs. */
  attempts: number;
  input: unknown;
}
