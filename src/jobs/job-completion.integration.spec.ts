import { and, eq, sql } from 'drizzle-orm';
import { JobClaimService } from './job-claim.service';
import {
  testTenantDbFactory,
  ensureTenantSchema,
  seedFlowJob,
  seedGraph,
  clearTenantSchema,
} from '../db/test/seed';
import {
  flowJobs,
  graphVersions,
  type GraphVersionStatus,
} from '../db/schema/tenant';

describe('JobClaimService completion of runs', () => {
  const tenantDbFactory = testTenantDbFactory();
  const service = new JobClaimService(tenantDbFactory);
  const schemaName = 'tenant_test_completion';
  const userId = '22222222-2222-2222-2222-222222222222';
  let graphId: string;

  const db = () => tenantDbFactory.getTenantDb(schemaName);

  beforeAll(async () => {
    await ensureTenantSchema(schemaName);
  });

  beforeEach(async () => {
    graphId = await seedGraph(tenantDbFactory, schemaName);
  });

  afterEach(async () => {
    await clearTenantSchema(tenantDbFactory, schemaName);
  });

  afterAll(async () => {
    await tenantDbFactory.closeAll();
  });

  async function seedVersion(version: number, status: GraphVersionStatus) {
    await db()
      .insert(graphVersions)
      .values({ graphId, version, status, definition: {} });
  }

  const seedJob = (overrides: Partial<typeof flowJobs.$inferInsert> = {}) =>
    seedFlowJob(tenantDbFactory, schemaName, {
      graphId,
      graphVersion: 1,
      userId,
      status: 'running',
      ...overrides,
    });

  /** A run that paused on a form (as markWaiting leaves it) and its resume. */
  async function seedPausedRun(graphVersion = 1) {
    const run = await seedJob({ graphVersion });
    await service.markWaiting(schemaName, run.id, run.id);
    const resume = await seedJob({
      type: 'resume',
      runId: run.id,
      graphVersion,
    });
    return { run, resume };
  }

  const statusOf = async (id: string) => {
    const [row] = await db().select().from(flowJobs).where(eq(flowJobs.id, id));
    return row.status;
  };

  const retireJobs = () =>
    db()
      .select()
      .from(flowJobs)
      .where(and(eq(flowJobs.graphId, graphId), eq(flowJobs.type, 'retire')));

  const finishers = [
    [
      'completed',
      (jobId: string) => service.complete(schemaName, jobId),
    ] as const,
    [
      'failed',
      (jobId: string) => service.fail(schemaName, jobId, 'boom'),
    ] as const,
  ];

  describe.each(finishers)('when a job ends %s', (status, finish) => {
    it("closes the run's waiting rows with the same status", async () => {
      await seedVersion(1, 'published');
      const { run, resume } = await seedPausedRun();
      // A second pause: the first resume is also left waiting.
      await service.markWaiting(schemaName, resume.id, run.id);
      const last = await seedJob({ type: 'resume', runId: run.id });

      await finish(last.id);

      expect(await statusOf(last.id)).toBe(status);
      expect(await statusOf(run.id)).toBe(status);
      expect(await statusOf(resume.id)).toBe(status);
    });

    it('leaves the waiting rows of other runs alone', async () => {
      await seedVersion(1, 'published');
      const mine = await seedPausedRun();
      const other = await seedPausedRun();

      await finish(mine.resume.id);

      expect(await statusOf(other.run.id)).toBe('waiting');
    });

    it('enqueues one retire job when the last run of a deprecated version ends', async () => {
      await seedVersion(1, 'deprecated');
      const { resume } = await seedPausedRun();

      await finish(resume.id);

      const jobs = await retireJobs();
      expect(jobs).toHaveLength(1);
      expect(jobs[0]).toMatchObject({
        graphId,
        graphVersion: 1,
        userId,
        status: 'pending',
        input: { graphId, version: 1 },
      });

      await finish(resume.id);
      expect(await retireJobs()).toHaveLength(1);
    });

    it('never enqueues retire for a published version', async () => {
      await seedVersion(1, 'published');
      const { resume } = await seedPausedRun();

      await finish(resume.id);

      expect(await retireJobs()).toEqual([]);
    });
  });

  it('retires after a run of a deprecated version that never paused', async () => {
    await seedVersion(1, 'deprecated');
    const run = await seedJob();

    await service.complete(schemaName, run.id);

    expect(await retireJobs()).toHaveLength(1);
  });

  it.each(['pending', 'running', 'waiting'] as const)(
    'waits while another run of the version is %s',
    async (status) => {
      await seedVersion(1, 'deprecated');
      const run = await seedJob();
      await seedJob({ status });

      await service.complete(schemaName, run.id);

      expect(await retireJobs()).toEqual([]);
    },
  );

  it('ignores runs of other versions and flows, and lifecycle jobs of the version', async () => {
    await seedVersion(1, 'deprecated');
    await seedVersion(2, 'published');
    const run = await seedJob();
    await seedJob({ graphVersion: 2 });
    await seedJob({ graphId: await seedGraph(tenantDbFactory, schemaName) });
    await seedJob({ type: 'cleanup', status: 'pending' });

    await service.complete(schemaName, run.id);

    expect(await retireJobs()).toHaveLength(1);
  });

  it.each(['pending', 'running'] as const)(
    'adds no retire job while one is %s',
    async (status) => {
      await seedVersion(1, 'deprecated');
      await seedJob({ type: 'retire', status });
      const run = await seedJob();

      await service.complete(schemaName, run.id);

      expect(await retireJobs()).toHaveLength(1);
    },
  );

  it.each(finishers)(
    'does not enqueue another retire when the retire job itself ends %s',
    async (_status, finish) => {
      await seedVersion(1, 'deprecated');
      const retire = await seedJob({ type: 'retire' });

      await finish(retire.id);

      expect(await retireJobs()).toHaveLength(1);
    },
  );

  it('enqueues exactly one retire job when the last two runs end at once', async () => {
    for (let version = 1; version <= 15; version++) {
      await seedVersion(version, 'deprecated');
      const first = await seedJob({ graphVersion: version });
      const second = await seedJob({ graphVersion: version });

      await Promise.all([
        service.complete(schemaName, first.id),
        service.complete(schemaName, second.id),
      ]);
    }

    const versions = (await retireJobs()).map((job) => job.graphVersion);
    expect(versions.sort((a, b) => a! - b!)).toEqual(
      Array.from({ length: 15 }, (_, i) => i + 1),
    );
  });

  it('enqueues nothing for a row created before flow versions existed', async () => {
    await seedVersion(1, 'deprecated');
    const run = await seedJob({ graphVersion: null });

    await service.complete(schemaName, run.id);

    expect(await statusOf(run.id)).toBe('completed');
    expect(await retireJobs()).toEqual([]);
  });

  it('still completes runs in a tenant schema without the flow version columns', async () => {
    const unmigrated = 'tenant_test_completion_unmigrated';
    await ensureTenantSchema(unmigrated);
    const other = tenantDbFactory.getTenantDb(unmigrated);
    await other.execute(sql`ALTER TABLE flow_jobs DROP COLUMN graph_version`);
    try {
      const { rows } = await other.execute<{ id: string }>(sql`
        INSERT INTO flow_jobs (type, graph_id, user_id, status)
        VALUES ('run', ${graphId}, ${userId}, 'running') RETURNING id
      `);

      await service.complete(unmigrated, rows[0].id);

      const after = await other.execute<{ status: string }>(
        sql`SELECT status FROM flow_jobs WHERE id = ${rows[0].id}`,
      );
      expect(after.rows[0].status).toBe('completed');
    } finally {
      await other.execute(
        sql`DROP SCHEMA ${sql.identifier(unmigrated)} CASCADE`,
      );
    }
  });
});
