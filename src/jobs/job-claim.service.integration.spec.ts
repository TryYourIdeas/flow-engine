import { eq } from 'drizzle-orm';
import { JobClaimService } from './job-claim.service';
import {
  testTenantDbFactory,
  ensureTenantSchema,
  seedFlowJob,
  clearTenantSchema,
} from '../db/test/seed';
import { flowJobs } from '../db/schema/tenant';

describe('JobClaimService', () => {
  const tenantDbFactory = testTenantDbFactory();
  const service = new JobClaimService(tenantDbFactory);
  const schemaName = 'tenant_test_job_claim';

  beforeAll(async () => {
    await ensureTenantSchema(schemaName);
  });

  afterEach(async () => {
    await clearTenantSchema(tenantDbFactory, schemaName);
  });

  afterAll(async () => {
    await tenantDbFactory.closeAll();
  });

  it('claims a pending job in the given tenant schema and marks it running', async () => {
    const seeded = await seedFlowJob(tenantDbFactory, schemaName);

    const claimed = await service.claimNext(schemaName, 'runs');

    expect(claimed).not.toBeNull();
    expect(claimed!.id).toBe(seeded.id);
    expect(claimed!.schemaName).toBe(schemaName);
    expect(claimed!.graphId).toBe(seeded.graphId);
  });

  it('returns null when there is no pending job in that schema', async () => {
    const claimed = await service.claimNext(schemaName, 'runs');
    expect(claimed).toBeNull();
  });

  it('never lets two concurrent claims in the same schema return the same job', async () => {
    await seedFlowJob(tenantDbFactory, schemaName);
    await seedFlowJob(tenantDbFactory, schemaName);

    const [first, second] = await Promise.all([
      service.claimNext(schemaName, 'runs'),
      service.claimNext(schemaName, 'runs'),
    ]);

    expect(first).not.toBeNull();
    expect(second).not.toBeNull();
    expect(first!.id).not.toBe(second!.id);
  });

  it('marks a running job waiting and records its runId', async () => {
    const seeded = await seedFlowJob(tenantDbFactory, schemaName);
    await service.claimNext(schemaName, 'runs');

    const runId = '33333333-3333-3333-3333-333333333333';
    await service.markWaiting(schemaName, seeded.id, runId);

    const db = tenantDbFactory.getTenantDb(schemaName);
    const [row] = await db.select().from(flowJobs).where(eq(flowJobs.id, seeded.id));
    expect(row.status).toBe('waiting');
    expect(row.runId).toBe(runId);
  });

  async function readJob(id: string) {
    const db = tenantDbFactory.getTenantDb(schemaName);
    const [row] = await db.select().from(flowJobs).where(eq(flowJobs.id, id));
    return row;
  }

  const minutesAgo = (minutes: number) =>
    new Date(Date.now() - minutes * 60_000);
  const minutesAhead = (minutes: number) =>
    new Date(Date.now() + minutes * 60_000);

  describe('lanes', () => {
    it.each(['publish', 'retire', 'cleanup'] as const)(
      'the runs lane never claims a %s job, the lifecycle lane does',
      async (type) => {
        const seeded = await seedFlowJob(tenantDbFactory, schemaName, { type });

        expect(await service.claimNext(schemaName, 'runs')).toBeNull();
        expect((await readJob(seeded.id)).status).toBe('pending');

        const claimed = await service.claimNext(schemaName, 'lifecycle');
        expect(claimed).toMatchObject({ id: seeded.id, type, attempts: 0 });
        expect((await readJob(seeded.id)).status).toBe('running');
      },
    );

    it.each(['run', 'resume'] as const)(
      'the lifecycle lane never claims a %s job, the runs lane does',
      async (type) => {
        const seeded = await seedFlowJob(tenantDbFactory, schemaName, { type });

        expect(await service.claimNext(schemaName, 'lifecycle')).toBeNull();
        expect((await readJob(seeded.id)).status).toBe('pending');

        const claimed = await service.claimNext(schemaName, 'runs');
        expect(claimed).toMatchObject({ id: seeded.id, type });
      },
    );

    it('does not claim a lifecycle job whose run_after is in the future', async () => {
      await seedFlowJob(tenantDbFactory, schemaName, {
        type: 'publish',
        runAfter: minutesAhead(5),
      });

      expect(await service.claimNext(schemaName, 'lifecycle')).toBeNull();
    });

    it('claims a lifecycle job whose run_after has passed, returning its attempts', async () => {
      const seeded = await seedFlowJob(tenantDbFactory, schemaName, {
        type: 'publish',
        attempts: 3,
        runAfter: minutesAgo(1),
      });

      const claimed = await service.claimNext(schemaName, 'lifecycle');

      expect(claimed).toMatchObject({ id: seeded.id, attempts: 3 });
    });
  });

  describe('leases', () => {
    it('reclaims a running lifecycle job not updated for more than 5 minutes, once', async () => {
      const seeded = await seedFlowJob(tenantDbFactory, schemaName, {
        type: 'publish',
        status: 'running',
        updatedAt: minutesAgo(6),
      });

      const claimed = await service.claimNext(schemaName, 'lifecycle');

      expect(claimed).toMatchObject({ id: seeded.id });
      expect(await service.claimNext(schemaName, 'lifecycle')).toBeNull();
    });

    it('does not reclaim a running lifecycle job with a fresh lease', async () => {
      await seedFlowJob(tenantDbFactory, schemaName, {
        type: 'publish',
        status: 'running',
        updatedAt: minutesAgo(4),
      });

      expect(await service.claimNext(schemaName, 'lifecycle')).toBeNull();
    });

    it('never reclaims a stale running run job in either lane', async () => {
      await seedFlowJob(tenantDbFactory, schemaName, {
        status: 'running',
        updatedAt: minutesAgo(60),
      });

      expect(await service.claimNext(schemaName, 'runs')).toBeNull();
      expect(await service.claimNext(schemaName, 'lifecycle')).toBeNull();
    });

    it.each(['waiting', 'completed', 'failed'] as const)(
      'never reclaims a stale %s lifecycle job',
      async (status) => {
        await seedFlowJob(tenantDbFactory, schemaName, {
          type: 'retire',
          status,
          updatedAt: minutesAgo(60),
        });

        expect(await service.claimNext(schemaName, 'lifecycle')).toBeNull();
      },
    );

    it('renewLease keeps a running job from being reclaimed', async () => {
      const seeded = await seedFlowJob(tenantDbFactory, schemaName, {
        type: 'publish',
        status: 'running',
        updatedAt: minutesAgo(6),
      });

      await service.renewLease(schemaName, seeded.id);

      expect(await service.claimNext(schemaName, 'lifecycle')).toBeNull();
    });

    it('renewLease leaves a job that is no longer running untouched', async () => {
      const updatedAt = minutesAgo(6);
      const seeded = await seedFlowJob(tenantDbFactory, schemaName, {
        type: 'publish',
        status: 'failed',
        updatedAt,
      });

      await service.renewLease(schemaName, seeded.id);

      expect((await readJob(seeded.id)).updatedAt).toEqual(updatedAt);
    });

    it('reschedule returns the job to pending with attempts, run_after and the error', async () => {
      const seeded = await seedFlowJob(tenantDbFactory, schemaName, {
        type: 'publish',
      });
      await service.claimNext(schemaName, 'lifecycle');
      const runAfter = minutesAhead(2);

      await service.reschedule(
        schemaName,
        seeded.id,
        1,
        runAfter,
        'iam timeout',
      );

      expect(await readJob(seeded.id)).toMatchObject({
        status: 'pending',
        attempts: 1,
        runAfter,
        error: 'iam timeout',
      });
      expect(await service.claimNext(schemaName, 'lifecycle')).toBeNull();
    });
  });
});
