import { sql } from 'drizzle-orm';
import { agents, graphVersions, llmConfigs } from '../db/schema/tenant';
import {
  clearTenantSchema,
  ensureTenantSchema,
  seedGraph,
  testTenantDbFactory,
} from '../db/test/seed';
import { AgentStepError, DrizzleAgentStepStore } from './agent-step.service';

describe('DrizzleAgentStepStore', () => {
  const tenantDbFactory = testTenantDbFactory();
  const store = new DrizzleAgentStepStore(tenantDbFactory);
  const schemaName = 'tenant_test_agent_step_store';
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

  async function seed() {
    const graphId = await seedGraph(tenantDbFactory, schemaName);
    await db()
      .insert(graphVersions)
      .values({ graphId, version: 2, status: 'published', definition: {} });
    const [config] = await db()
      .insert(llmConfigs)
      .values({
        name: 'Main',
        model: 'claude-sonnet-5-5',
        baseUrl: 'https://gw.example.com',
        encryptedApiKey: 'iv:tag:cipher',
      })
      .returning();
    await db().insert(agents).values({
      graphId,
      graphVersion: 2,
      nodeId: 'n1',
      name: 'helper',
      iamName: 'fabcde-helper',
      description: 'Helps',
      profileName: 'p',
      status: 'registered',
      subject: 'agent:acme:helper',
      kid: 'kid-1',
      promptId: '33333333-3333-4333-8333-333333333333',
      promptVersion: 3,
      llmConfigId: config.id,
      llmBaseUrl: 'https://gw.example.com',
      llmModel: 'claude-haiku-5-5',
    });
    return { graphId, config };
  }

  it('reads the agent row of a node and its model configuration', async () => {
    const { graphId, config } = await seed();
    const row = await store.agent(schemaName, graphId, 2, 'n1');
    expect(row).toMatchObject({
      name: 'helper',
      iamName: 'fabcde-helper',
      status: 'registered',
      subject: 'agent:acme:helper',
      kid: 'kid-1',
      keyVersion: 1,
      promptVersion: 3,
      llmConfigId: config.id,
      llmBaseUrl: 'https://gw.example.com',
      llmModel: 'claude-haiku-5-5',
    });
    expect(await store.llmConfig(schemaName, config.id)).toEqual({
      id: config.id,
      baseUrl: 'https://gw.example.com',
      encryptedApiKey: 'iv:tag:cipher',
    });
  });

  it('finds nothing for another node, version or configuration', async () => {
    const { graphId } = await seed();
    expect(await store.agent(schemaName, graphId, 2, 'other')).toBeNull();
    expect(await store.agent(schemaName, graphId, 9, 'n1')).toBeNull();
    expect(
      await store.llmConfig(schemaName, '99999999-9999-4999-8999-999999999999'),
    ).toBeNull();
  });

  it('says the tenant is not migrated instead of failing with raw SQL', async () => {
    const { graphId } = await seed();
    await db().execute(sql`ALTER TABLE agents DROP COLUMN llm_model`);
    try {
      const error = await store
        .agent(schemaName, graphId, 2, 'n1')
        .catch((e) => e as unknown);
      expect(error).toBeInstanceOf(AgentStepError);
      expect((error as AgentStepError).code).toBe('NOT_MIGRATED');
    } finally {
      await db().execute(sql`ALTER TABLE agents ADD COLUMN llm_model text`);
    }
  });
});
