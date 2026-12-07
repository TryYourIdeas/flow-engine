"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.JobLease = exports.LeaseLostError = void 0;
const common_1 = require("@nestjs/common");
const drizzle_orm_1 = require("drizzle-orm");
class LeaseLostError extends Error {
    constructor(jobId) {
        super(`the lease of job ${jobId} was lost`);
        this.name = 'LeaseLostError';
    }
}
exports.LeaseLostError = LeaseLostError;
class JobLease {
    tenantDbFactory;
    schemaName;
    jobId;
    logger = new common_1.Logger(JobLease.name);
    fence = '';
    lost = false;
    heartbeat;
    tail = Promise.resolve();
    constructor(tenantDbFactory, schemaName, jobId) {
        this.tenantDbFactory = tenantDbFactory;
        this.schemaName = schemaName;
        this.jobId = jobId;
    }
    db() {
        return this.tenantDbFactory.getTenantDb(this.schemaName);
    }
    async acquire() {
        const result = await this.db().execute((0, drizzle_orm_1.sql) `
      UPDATE flow_jobs SET attempts = attempts + 1, updated_at = clock_timestamp()
      WHERE id = ${this.jobId} AND status = 'running'
      RETURNING attempts, error, updated_at::text AS fence
    `);
        const row = result.rows[0];
        if (!row)
            return null;
        this.fence = row.fence;
        return { attempt: row.attempts, previousError: row.error };
    }
    write(work) {
        const next = this.tail.then(async () => {
            if (this.lost)
                throw new LeaseLostError(this.jobId);
            let fence = '';
            const result = await this.db().transaction(async (tx) => {
                const renewed = await tx.execute((0, drizzle_orm_1.sql) `
          UPDATE flow_jobs SET updated_at = clock_timestamp()
          WHERE id = ${this.jobId} AND status = 'running'
            AND updated_at = ${this.fence}::timestamptz
          RETURNING updated_at::text AS fence
        `);
                if (!renewed.rows[0]) {
                    this.lost = true;
                    throw new LeaseLostError(this.jobId);
                }
                fence = renewed.rows[0].fence;
                return work(tx);
            });
            this.fence = fence;
            return result;
        });
        this.tail = next.catch(() => undefined);
        return next;
    }
    renew() {
        return this.write(() => Promise.resolve());
    }
    startHeartbeat(intervalMs) {
        this.heartbeat = setInterval(() => {
            this.renew().catch((err) => {
                this.logger.warn(`lease renewal failed: job=${this.jobId} schema=${this.schemaName}: ${err instanceof Error ? err.message : String(err)}`);
                if (err instanceof LeaseLostError)
                    this.stopHeartbeat();
            });
        }, intervalMs);
    }
    stopHeartbeat() {
        clearInterval(this.heartbeat);
    }
}
exports.JobLease = JobLease;
//# sourceMappingURL=job-lease.js.map