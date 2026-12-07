import { Injectable, Logger } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import type { TenantDbFactory } from '../db/tenantDb';
import {
  LIFECYCLE_JOB_TYPES,
  type ClaimedJob,
  type JobType,
} from './job.types';

// getTenantDb() infers a union of two database types, whose `transaction`
// would type its callback's argument as `any`; this is their common shape.
type TenantDb = NodePgDatabase<Record<string, unknown>>;
type TenantTx = Parameters<Parameters<TenantDb['transaction']>[0]>[0];

const logger = new Logger('JobClaimService');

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

/**
 * Enqueues the `retire` job of a flow version that is `deprecated`, has no run
 * in progress and no retire job already queued. Returns whether it did.
 *
 * Call it inside the transaction that ended a run or deprecated the version,
 * after that write. It locks the version row until that transaction ends, so of
 * two runs ending at once the second one sees the first as ended.
 */
export async function enqueueRetireIfIdle(
  tx: TenantTx,
  graphId: string,
  version: number,
  userId: string,
): Promise<boolean> {
  const locked = await tx.execute<{ status: string }>(sql`
    SELECT status FROM flow_builder_graph_versions
    WHERE graph_id = ${graphId} AND version = ${version}
    FOR NO KEY UPDATE
  `);
  if (locked.rows[0]?.status !== 'deprecated') return false;

  // A separate statement: its snapshot is taken after the lock was obtained.
  const input = JSON.stringify({ graphId, version });
  const inserted = await tx.execute(sql`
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
    await this.finish(schemaName, jobId, 'completed');
  }

  async fail(schemaName: string, jobId: string, error: string): Promise<void> {
    await this.finish(schemaName, jobId, 'failed', error);
  }

  /**
   * Ends a job. When it is a run or resume job, in the same transaction also
   * ends the run's earlier rows, left `waiting` at each pause, and triggers the
   * retirement of a deprecated version that has just lost its last run.
   */
  private async finish(
    schemaName: string,
    jobId: string,
    status: 'completed' | 'failed',
    error?: string,
  ): Promise<void> {
    const db: TenantDb = this.tenantDbFactory.getTenantDb(schemaName);
    const setError = error === undefined ? sql`` : sql`, error = ${error}`;
    await db.transaction(async (tx) => {
      // graph_version is read through to_jsonb so that ending a run does not
      // depend on the tenant schema having that column (NULL without it).
      const ended = await tx.execute<{
        type: JobType;
        graph_id: string;
        graph_version: number | null;
        user_id: string;
        run_id: string | null;
      }>(sql`
        UPDATE flow_jobs AS job
        SET status = ${status}, updated_at = now()${setError}
        WHERE id = ${jobId}
        RETURNING type, graph_id, user_id, run_id,
          (to_jsonb(job.*) ->> 'graph_version')::integer AS graph_version
      `);
      const job = ended.rows[0];
      if (!job || (job.type !== 'run' && job.type !== 'resume')) return;

      if (job.run_id) {
        const closed = await tx.execute(sql`
          UPDATE flow_jobs SET status = ${status}, updated_at = now()
          WHERE run_id = ${job.run_id} AND status = 'waiting'
            AND type IN ('run', 'resume')
        `);
        if (closed.rowCount && process.env.NUXT_ADD_DEBUG_LOGS === 'true') {
          logger.log(
            `closed ${closed.rowCount} waiting row(s) as ${status}: schema=${schemaName} runId=${job.run_id}`,
          );
        }
      }

      // NULL for runs started before flow versions existed.
      if (job.graph_version === null) return;
      const enqueued = await enqueueRetireIfIdle(
        tx,
        job.graph_id,
        job.graph_version,
        job.user_id,
      );
      if (enqueued) {
        logger.log(
          `retire job enqueued: schema=${schemaName} graphId=${job.graph_id} version=${job.graph_version} after job=${jobId}`,
        );
      }
    });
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
