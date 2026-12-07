"use strict";
var __decorate = (this && this.__decorate) || function (decorators, target, key, desc) {
    var c = arguments.length, r = c < 3 ? target : desc === null ? desc = Object.getOwnPropertyDescriptor(target, key) : desc, d;
    if (typeof Reflect === "object" && typeof Reflect.decorate === "function") r = Reflect.decorate(decorators, target, key, desc);
    else for (var i = decorators.length - 1; i >= 0; i--) if (d = decorators[i]) r = (c < 3 ? d(r) : c > 3 ? d(target, key, r) : d(target, key)) || r;
    return c > 3 && r && Object.defineProperty(target, key, r), r;
};
var __metadata = (this && this.__metadata) || function (k, v) {
    if (typeof Reflect === "object" && typeof Reflect.metadata === "function") return Reflect.metadata(k, v);
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.JobClaimService = void 0;
exports.enqueueRetireIfIdle = enqueueRetireIfIdle;
const common_1 = require("@nestjs/common");
const drizzle_orm_1 = require("drizzle-orm");
const job_types_1 = require("./job.types");
const logger = new common_1.Logger('JobClaimService');
const LIFECYCLE_LEASE_MINUTES = 5;
const lifecycleTypes = drizzle_orm_1.sql.join(job_types_1.LIFECYCLE_JOB_TYPES.map((type) => (0, drizzle_orm_1.sql) `${type}`), (0, drizzle_orm_1.sql) `, `);
const claimableRun = (0, drizzle_orm_1.sql) `type IN ('run', 'resume') AND status = 'pending'`;
const claimableLifecycle = (0, drizzle_orm_1.sql) `type IN (${lifecycleTypes}) AND (
  (status = 'pending' AND (run_after IS NULL OR run_after <= now()))
  OR (status = 'running' AND updated_at < now() - make_interval(mins => ${LIFECYCLE_LEASE_MINUTES}))
)`;
async function enqueueRetireIfIdle(tx, graphId, version, userId) {
    const locked = await tx.execute((0, drizzle_orm_1.sql) `
    SELECT status FROM flow_builder_graph_versions
    WHERE graph_id = ${graphId} AND version = ${version}
    FOR NO KEY UPDATE
  `);
    if (locked.rows[0]?.status !== 'deprecated')
        return false;
    const input = JSON.stringify({ graphId, version });
    const inserted = await tx.execute((0, drizzle_orm_1.sql) `
    INSERT INTO flow_jobs (type, graph_id, graph_version, user_id, input)
    SELECT 'retire', ${graphId}::uuid, ${version}::integer, ${userId}::uuid, ${input}::jsonb
    WHERE NOT EXISTS (
      SELECT 1 FROM flow_jobs
      WHERE graph_id = ${graphId} AND graph_version = ${version} AND (
        (type IN ('run', 'resume') AND status IN ('pending', 'running', 'waiting'))
        OR (type = 'retire' AND status IN ('pending', 'running'))
      )
    )
  `);
    return inserted.rowCount === 1;
}
let JobClaimService = class JobClaimService {
    tenantDbFactory;
    constructor(tenantDbFactory) {
        this.tenantDbFactory = tenantDbFactory;
    }
    async claimNext(schemaName, lane) {
        const db = this.tenantDbFactory.getTenantDb(schemaName);
        const claimable = lane === 'runs' ? claimableRun : claimableLifecycle;
        const attempts = lane === 'runs' ? (0, drizzle_orm_1.sql) `0 AS attempts` : (0, drizzle_orm_1.sql) `attempts`;
        const result = await db.execute((0, drizzle_orm_1.sql) `
      UPDATE flow_jobs
      SET status = 'running', updated_at = now()
      WHERE id = (
        SELECT id FROM flow_jobs
        WHERE ${claimable}
        ORDER BY created_at
        FOR UPDATE SKIP LOCKED
        LIMIT 1
      )
      RETURNING id, type, graph_id, user_id, run_id, input, ${attempts}
    `);
        const row = result.rows[0];
        if (!row)
            return null;
        return {
            id: row.id,
            type: row.type,
            schemaName,
            graphId: row.graph_id,
            userId: row.user_id,
            runId: row.run_id,
            attempts: row.attempts,
            input: row.input,
        };
    }
    async complete(schemaName, jobId) {
        await this.finish(schemaName, jobId, 'completed');
    }
    async fail(schemaName, jobId, error) {
        await this.finish(schemaName, jobId, 'failed', error);
    }
    async finish(schemaName, jobId, status, error) {
        const db = this.tenantDbFactory.getTenantDb(schemaName);
        const setError = error === undefined ? (0, drizzle_orm_1.sql) `` : (0, drizzle_orm_1.sql) `, error = ${error}`;
        await db.transaction(async (tx) => {
            const ended = await tx.execute((0, drizzle_orm_1.sql) `
        UPDATE flow_jobs AS job
        SET status = ${status}, updated_at = now()${setError}
        WHERE id = ${jobId}
        RETURNING type, graph_id, user_id, run_id,
          (to_jsonb(job.*) ->> 'graph_version')::integer AS graph_version
      `);
            const job = ended.rows[0];
            if (!job || (job.type !== 'run' && job.type !== 'resume'))
                return;
            if (job.run_id) {
                const closed = await tx.execute((0, drizzle_orm_1.sql) `
          UPDATE flow_jobs SET status = ${status}, updated_at = now()
          WHERE run_id = ${job.run_id} AND status = 'waiting'
            AND type IN ('run', 'resume')
        `);
                if (closed.rowCount && process.env.NUXT_ADD_DEBUG_LOGS === 'true') {
                    logger.log(`closed ${closed.rowCount} waiting row(s) as ${status}: schema=${schemaName} runId=${job.run_id}`);
                }
            }
            if (job.graph_version === null)
                return;
            const enqueued = await enqueueRetireIfIdle(tx, job.graph_id, job.graph_version, job.user_id);
            if (enqueued) {
                logger.log(`retire job enqueued: schema=${schemaName} graphId=${job.graph_id} version=${job.graph_version} after job=${jobId}`);
            }
        });
    }
    async markWaiting(schemaName, jobId, runId) {
        const db = this.tenantDbFactory.getTenantDb(schemaName);
        await db.execute((0, drizzle_orm_1.sql) `
      UPDATE flow_jobs SET status = 'waiting', run_id = ${runId}, updated_at = now() WHERE id = ${jobId}
    `);
    }
};
exports.JobClaimService = JobClaimService;
exports.JobClaimService = JobClaimService = __decorate([
    (0, common_1.Injectable)(),
    __metadata("design:paramtypes", [Function])
], JobClaimService);
//# sourceMappingURL=job-claim.service.js.map