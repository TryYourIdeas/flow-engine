import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import * as tenantSchema from '../db/schema/tenant';
import type { TenantDbFactory } from '../db/tenantDb';
type TenantDb = NodePgDatabase<typeof tenantSchema>;
export type TenantTx = Parameters<Parameters<TenantDb['transaction']>[0]>[0];
export declare class LeaseLostError extends Error {
    constructor(jobId: string);
}
export declare class JobLease {
    private readonly tenantDbFactory;
    private readonly schemaName;
    private readonly jobId;
    private readonly logger;
    private fence;
    private lost;
    private heartbeat?;
    private tail;
    constructor(tenantDbFactory: TenantDbFactory, schemaName: string, jobId: string);
    private db;
    acquire(): Promise<{
        attempt: number;
        previousError: string | null;
    } | null>;
    write<T>(work: (tx: TenantTx) => Promise<T>): Promise<T>;
    renew(): Promise<void>;
    startHeartbeat(intervalMs: number): void;
    stopHeartbeat(): void;
}
export {};
