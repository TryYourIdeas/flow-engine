export declare const LIFECYCLE_JOB_TYPES: readonly ["publish", "retire", "cleanup"];
export type LifecycleJobType = (typeof LIFECYCLE_JOB_TYPES)[number];
export declare const JOB_TYPES: readonly ["run", "resume", "publish", "retire", "cleanup"];
export type JobType = (typeof JOB_TYPES)[number];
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
    attempts: number;
    input: unknown;
}
