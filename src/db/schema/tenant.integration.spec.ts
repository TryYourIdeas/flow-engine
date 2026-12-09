import { eq, getTableColumns, getTableName, sql } from 'drizzle-orm';
import type { PgTable } from 'drizzle-orm/pg-core';
import {
  testTenantDbFactory,
  ensureTenantSchema,
  seedGraph,
  seedFlowJob,
  clearTenantSchema,
} from '../test/seed';
import {
  agents,
  flowJobs,
  graphVersions,
  llmConfigs,
  tenantConfig,
} from './tenant';

describe('tenant schema mirror', () => {
  const tenantDbFactory = testTenantDbFactory();
  const schemaName = 'tenant_test_schema_mirror';
  const db = () => tenantDbFactory.getTenantDb(schemaName);

  beforeAll(async () => {
    await ensureTenantSchema(schemaName);
  });

  afterEach(async () => {
    await clearTenantSchema(tenantDbFactory, schemaName);
  });

  afterAll(async () => {
    await tenantDbFactory.closeAll();
  });

  it('can set up the same tenant schema twice', async () => {
    await expect(ensureTenantSchema(schemaName)).resolves.toBeUndefined();
  });

  it('inserts and reads a flow version', async () => {
    const graphId = await seedGraph(tenantDbFactory, schemaName);
    const definition = { version: 1, nodes: [], edges: [] };

    await db()
      .insert(graphVersions)
      .values({ graphId, version: 1, status: 'publishing', definition });
    const [row] = await db()
      .select()
      .from(graphVersions)
      .where(eq(graphVersions.graphId, graphId));

    expect(row).toMatchObject({
      graphId,
      version: 1,
      status: 'publishing',
      definition,
      publishError: null,
      createdBy: null,
      publishedBy: null,
      publishedAt: null,
      deprecatedAt: null,
    });
    expect(row.createdAt).toBeInstanceOf(Date);
    expect(row.updatedAt).toBeInstanceOf(Date);
  });

  it('inserts and reads an agent of a flow version', async () => {
    const graphId = await seedGraph(tenantDbFactory, schemaName);
    await db()
      .insert(graphVersions)
      .values({ graphId, version: 1, status: 'publishing', definition: {} });
    const values = {
      graphId,
      graphVersion: 1,
      nodeId: 'agent-1',
      name: 'Helper',
      iamName: 'fabc12-helper',
      description: 'Helps',
      profileName: 'Member',
      status: 'pending' as const,
    };

    const [inserted] = await db().insert(agents).values(values).returning();

    expect(inserted).toMatchObject({
      ...values,
      profileId: null,
      appIds: [],
      agentId: null,
      subject: null,
      kid: null,
      publicJwk: null,
      keyVersion: 1,
      error: null,
      registeredAt: null,
      retiredAt: null,
    });

    const publicJwk = { kty: 'OKP', crv: 'Ed25519', x: 'abc' };
    await db()
      .update(agents)
      .set({ status: 'registered', appIds: ['app-a', 'app-b'], publicJwk })
      .where(eq(agents.id, inserted.id));
    const [updated] = await db()
      .select()
      .from(agents)
      .where(eq(agents.id, inserted.id));

    expect(updated).toMatchObject({
      status: 'registered',
      appIds: ['app-a', 'app-b'],
      publicJwk,
    });
  });

  it('inserts and reads a tenant_config row', async () => {
    await db()
      .insert(tenantConfig)
      .values({ key: 'iam_registrar_token', value: { token: 'cipher' } });

    const [row] = await db()
      .select()
      .from(tenantConfig)
      .where(eq(tenantConfig.key, 'iam_registrar_token'));

    expect(row.value).toEqual({ token: 'cipher' });
  });

  it('inserts and reads a lifecycle job with its version and retry columns', async () => {
    const graphId = await seedGraph(tenantDbFactory, schemaName);
    const runAfter = new Date('2030-01-01T00:00:00.000Z');

    const publish = await seedFlowJob(tenantDbFactory, schemaName, {
      type: 'publish',
      graphId,
      graphVersion: 2,
      input: { graphId, version: 2 },
      attempts: 3,
      runAfter,
    });
    const run = await seedFlowJob(tenantDbFactory, schemaName);

    expect(publish).toMatchObject({
      type: 'publish',
      graphVersion: 2,
      attempts: 3,
      runAfter,
    });
    expect(run).toMatchObject({
      graphVersion: null,
      attempts: 0,
      runAfter: null,
    });
  });

  it.each<[string, PgTable]>([
    ['flow_builder_graph_versions', graphVersions],
    ['agents', agents],
    ['tenant_config', tenantConfig],
    ['flow_jobs', flowJobs],
  ])(
    'mirrors exactly the columns and nullability of %s',
    async (tableName, table) => {
      const result = await db().execute<{
        column_name: string;
        is_nullable: 'YES' | 'NO';
      }>(sql`
        SELECT column_name, is_nullable FROM information_schema.columns
        WHERE table_schema = ${schemaName} AND table_name = ${tableName}
      `);

      expect(getTableName(table)).toBe(tableName);
      expect(
        Object.values(getTableColumns(table))
          .map((column) => `${column.name}:${column.notNull}`)
          .sort(),
      ).toEqual(
        result.rows
          .map((row) => `${row.column_name}:${row.is_nullable === 'NO'}`)
          .sort(),
      );
    },
  );

  it('stores what an agent runs with and reads its model configuration', async () => {
    const graphId = await seedGraph(tenantDbFactory, schemaName);
    await db()
      .insert(graphVersions)
      .values({ graphId, version: 1, status: 'published', definition: {} });
    const [config] = await db()
      .insert(llmConfigs)
      .values({
        name: 'Main',
        model: 'claude-sonnet-5-5',
        baseUrl: null,
        encryptedApiKey: 'iv:tag:cipher',
      })
      .returning();
    const promptId = '33333333-3333-4333-8333-333333333333';
    await db().insert(agents).values({
      graphId,
      graphVersion: 1,
      nodeId: 'n1',
      name: 'helper',
      iamName: 'fabcde-helper',
      description: 'Helps',
      profileName: 'p',
      status: 'registered',
      promptId,
      promptVersion: 3,
      llmConfigId: config.id,
      llmBaseUrl: 'https://gateway.example.com',
      llmModel: 'claude-haiku-5-5',
    });

    const [row] = await db()
      .select()
      .from(agents)
      .where(eq(agents.graphId, graphId));
    expect(row).toMatchObject({
      promptId,
      promptVersion: 3,
      llmConfigId: config.id,
      llmBaseUrl: 'https://gateway.example.com',
      llmModel: 'claude-haiku-5-5',
    });
    const [read] = await db()
      .select()
      .from(llmConfigs)
      .where(eq(llmConfigs.id, config.id));
    expect(read).toMatchObject({
      name: 'Main',
      provider: 'anthropic',
      model: 'claude-sonnet-5-5',
      baseUrl: null,
      encryptedApiKey: 'iv:tag:cipher',
    });
  });
});
