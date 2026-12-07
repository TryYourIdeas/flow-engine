import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import type { TenantDbFactory } from '../db/tenantDb';
import { type ClaimedJob } from './job.types';
type TenantDb = NodePgDatabase<Record<string, unknown>>;
type TenantTx = Parameters<Parameters<TenantDb['transaction']>[0]>[0];
export type JobLane = 'runs' | 'lifecycle';
export declare function enqueueRetireIfIdle(tx: TenantTx, graphId: string, version: number, userId: string): Promise<boolean>;
export declare class JobClaimService {
    private readonly tenantDbFactory;
    constructor(tenantDbFactory: TenantDbFactory);
    claimNext(schemaName: string, lane: JobLane): Promise<ClaimedJob | null>;
    complete(schemaName: string, jobId: string): Promise<void>;
    fail(schemaName: string, jobId: string, error: string): Promise<void>;
    private finish;
    markWaiting(schemaName: string, jobId: string, runId: string): Promise<void>;
}
export {};
