import { Injectable } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import type { TenantDbFactory } from '../db/tenantDb';
import {
  LIFECYCLE_JOB_TYPES,
  type ClaimedJob,
  type JobType,
} from './job.types';

/**
 * `runs` is the graph worker's queue (run, resume); `lifecycle` is the queue of
 * publish, retire and cleanup jobs. A job type belongs to exactly one lane.
 */
export type JobLane = 'runs' | 'lifecycle';

/**
 * A `running` lifecycle job not updated for this long is taken to be abandoned
 * (engine crash) and is claimed again. Its worker must renew it more often.
 */
const LIFECYCLE_LEASE_MINUTES = 5;

const lifecycleTypes = sql.join(
  LIFECYCLE_JOB_TYPES.map((type) => sql`${type}`),
  sql`, `,
);

// Run jobs are never retried or reclaimed.
const claimableRun = sql`type IN ('run', 'resume') AND status = 'pending'`;

const claimableLifecycle = sql`type IN (${lifecycleTypes}) AND (
  (status = 'pending' AND (run_after IS NULL OR run_after <= now()))
  OR (status = 'running' AND updated_at < now() - make_interval(mins => ${LIFECYCLE_LEASE_MINUTES}))
)`;

@Injectable()
export class JobClaimService {
  constructor(private readonly tenantDbFactory: TenantDbFactory) {}

  async claimNext(
    schemaName: string,
    lane: JobLane,
  ): Promise<ClaimedJob | null> {
    const db = this.tenantDbFactory.getTenantDb(schemaName);
    const claimable = lane === 'runs' ? claimableRun : claimableLifecycle;
    // The runs lane does not read `attempts`, so claiming runs does not depend
    // on a tenant schema having the retry columns.
    const attempts = lane === 'runs' ? sql`0 AS attempts` : sql`attempts`;
    const result = await db.execute<{
      id: string;
      type: JobType;
      graph_id: string;
      user_id: string;
      run_id: string | null;
      input: unknown;
      attempts: number;
    }>(sql`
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
    if (!row) return null;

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

  /** Pushes back the lease expiry of a lifecycle job still being worked on. */
  async renewLease(schemaName: string, jobId: string): Promise<void> {
    const db = this.tenantDbFactory.getTenantDb(schemaName);
    await db.execute(sql`
      UPDATE flow_jobs SET updated_at = now() WHERE id = ${jobId} AND status = 'running'
    `);
  }

  /** Returns a lifecycle job to the queue, to be claimed again from `runAfter`. */
  async reschedule(
    schemaName: string,
    jobId: string,
    attempts: number,
    runAfter: Date,
    error: string,
  ): Promise<void> {
    const db = this.tenantDbFactory.getTenantDb(schemaName);
    await db.execute(sql`
      UPDATE flow_jobs
      SET status = 'pending', attempts = ${attempts}, run_after = ${runAfter.toISOString()},
          error = ${error}, updated_at = now()
      WHERE id = ${jobId}
    `);
  }

  async complete(schemaName: string, jobId: string): Promise<void> {
    const db = this.tenantDbFactory.getTenantDb(schemaName);
    await db.execute(sql`
      UPDATE flow_jobs SET status = 'completed', updated_at = now() WHERE id = ${jobId}
    `);
  }

  async fail(schemaName: string, jobId: string, error: string): Promise<void> {
    const db = this.tenantDbFactory.getTenantDb(schemaName);
    await db.execute(sql`
      UPDATE flow_jobs SET status = 'failed', error = ${error}, updated_at = now() WHERE id = ${jobId}
    `);
  }

  async markWaiting(
    schemaName: string,
    jobId: string,
    runId: string,
  ): Promise<void> {
    const db = this.tenantDbFactory.getTenantDb(schemaName);
    await db.execute(sql`
      UPDATE flow_jobs SET status = 'waiting', run_id = ${runId}, updated_at = now() WHERE id = ${jobId}
    `);
  }
}
