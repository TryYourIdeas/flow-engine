import { Logger } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import * as tenantSchema from '../db/schema/tenant';
import type { TenantDbFactory } from '../db/tenantDb';

type TenantDb = NodePgDatabase<typeof tenantSchema>;
export type TenantTx = Parameters<Parameters<TenantDb['transaction']>[0]>[0];

/** Another instance took the job over; nothing more may be written for it. */
export class LeaseLostError extends Error {
  constructor(jobId: string) {
    super(`the lease of job ${jobId} was lost`);
    this.name = 'LeaseLostError';
  }
}

/**
 * Ownership of one claimed lifecycle job. `flow_jobs.updated_at` is the fence:
 * the owner remembers the value it wrote last, and writes only while the row
 * still holds it. A reclaim by another instance changes it. Every write for the
 * job goes through `write`, which also renews the lease.
 *
 * A tenant db handle is fetched for each operation and never kept: another loop
 * may evict and end the pool while an iam call is pending.
 */
export class JobLease {
  private readonly logger = new Logger(JobLease.name);
  private fence = '';
  private lost = false;
  private heartbeat?: NodeJS.Timeout;
  // Operations are serialised: each one moves the fence for the next.
  private tail: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly tenantDbFactory: TenantDbFactory,
    private readonly schemaName: string,
    private readonly jobId: string,
  ) {}

  private db(): TenantDb {
    return this.tenantDbFactory.getTenantDb(this.schemaName) as TenantDb;
  }

  /**
   * Takes ownership of a `running` job and counts this attempt before any work
   * is done, so a job that crashes the engine cannot be retried forever.
   * Returns null when the job is no longer running.
   */
  async acquire(): Promise<{
    attempt: number;
    previousError: string | null;
  } | null> {
    const result = await this.db().execute<{
      attempts: number;
      error: string | null;
      fence: string;
    }>(sql`
      UPDATE flow_jobs SET attempts = attempts + 1, updated_at = clock_timestamp()
      WHERE id = ${this.jobId} AND status = 'running'
      RETURNING attempts, error, updated_at::text AS fence
    `);
    const row = result.rows[0];
    if (!row) return null;
    this.fence = row.fence;
    return { attempt: row.attempts, previousError: row.error };
  }

  /** Runs `work` in a transaction, only while this instance owns the job. */
  write<T>(work: (tx: TenantTx) => Promise<T>): Promise<T> {
    const next = this.tail.then(async () => {
      if (this.lost) throw new LeaseLostError(this.jobId);
      let fence = '';
      const result = await this.db().transaction(async (tx) => {
        const renewed = await tx.execute<{ fence: string }>(sql`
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

  renew(): Promise<void> {
    return this.write(() => Promise.resolve());
  }

  /** Keeps the lease while a single operation takes long. */
  startHeartbeat(intervalMs: number): void {
    this.heartbeat = setInterval(() => {
      this.renew().catch((err: unknown) => {
        this.logger.warn(
          `lease renewal failed: job=${this.jobId} schema=${this.schemaName}: ${err instanceof Error ? err.message : String(err)}`,
        );
        if (err instanceof LeaseLostError) this.stopHeartbeat();
      });
    }, intervalMs);
  }

  stopHeartbeat(): void {
    clearInterval(this.heartbeat);
  }
}
