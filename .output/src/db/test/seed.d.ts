import { createDb } from '../client';
import { tenants } from '../schema/public';
import { flowJobs } from '../schema/tenant';
import { TenantDbFactory } from '../tenantDb';
export declare function testDb(): {
    db: import("drizzle-orm/node-postgres").NodePgDatabase<typeof import("../schema/public")> & {
        $client: import("pg").Pool;
    };
    pool: import("pg").Pool;
};
export declare function testTenantDbFactory(): TenantDbFactory;
export declare function seedTenant(db: ReturnType<typeof createDb>['db'], overrides?: Partial<typeof tenants.$inferInsert>): Promise<{
    id: string;
    slug: string;
    schemaName: string;
}>;
export declare function clearTenants(db: ReturnType<typeof createDb>['db']): Promise<void>;
export declare function ensureTenantsTable(): Promise<void>;
export declare function ensureTenantSchema(schemaName: string): Promise<void>;
export declare function seedGraph(tenantDbFactory: TenantDbFactory, schemaName: string): Promise<string>;
export declare function seedFlowJob(tenantDbFactory: TenantDbFactory, schemaName: string, overrides?: Partial<typeof flowJobs.$inferInsert>): Promise<{
    id: string;
    error: string | null;
    type: "publish" | "retire" | "cleanup" | "run" | "resume";
    graphId: string;
    graphVersion: number | null;
    userId: string;
    runId: string | null;
    input: unknown;
    status: "pending" | "running" | "waiting" | "completed" | "failed";
    attempts: number;
    runAfter: Date | null;
    createdAt: Date;
    updatedAt: Date;
}>;
export declare function clearTenantSchema(tenantDbFactory: TenantDbFactory, schemaName: string): Promise<void>;
