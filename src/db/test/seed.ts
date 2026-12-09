import { sql } from 'drizzle-orm';
import { createDb } from '../client';
import { tenants } from '../schema/public';
import { flowJobs } from '../schema/tenant';
import { TenantDbFactory } from '../tenantDb';
import { readMigration } from './migration-sql';

export function testDb() {
  const connectionString =
    process.env.DATABASE_URL ??
    'postgres://flow_engine:flow_engine@localhost:5433/flow_engine';
  return createDb(connectionString);
}

export function testTenantDbFactory() {
  const connectionString =
    process.env.DATABASE_URL ??
    'postgres://flow_engine:flow_engine@localhost:5433/flow_engine';
  return new TenantDbFactory(connectionString);
}

export async function seedTenant(
  db: ReturnType<typeof createDb>['db'],
  overrides: Partial<typeof tenants.$inferInsert> = {},
) {
  const [row] = await db
    .insert(tenants)
    .values({
      slug: `tenant-${Math.random().toString(36).slice(2, 10)}`,
      schemaName: `tenant_test_${Math.random().toString(36).slice(2, 10)}`,
      ...overrides,
    })
    .returning();
  return row;
}

export async function clearTenants(db: ReturnType<typeof createDb>['db']) {
  await db.delete(tenants);
}

/**
 * Creates public.tenants (if missing) with the columns flow-engine reads - a
 * local stand-in for home's migration, which owns that table in real
 * environments. Without it, any test touching the tenant registry fails with
 * `relation "tenants" does not exist`.
 */
export async function ensureTenantsTable() {
  const { db, pool } = testDb();
  try {
    await db.execute(
      sql.raw(`
      CREATE TABLE IF NOT EXISTS public.tenants (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        slug text NOT NULL UNIQUE,
        schema_name text NOT NULL UNIQUE
      )
    `),
    );
  } finally {
    await pool.end();
  }
}

/**
 * Creates a tenant schema (if missing) with the tables flow-engine needs: a
 * minimal local stand-in for home's earlier tenant migrations (see
 * docs/superpowers/plans/2026-08-27-flow-engine-core.md), then home's real
 * migration 0015 on top of it. Safe to call repeatedly.
 */
export async function ensureTenantSchema(schemaName: string) {
  const { db, pool } = testDb();
  try {
    await createTenantSchemaAndTables(db, schemaName);
    await applyHomeMigrations(pool, schemaName);
  } finally {
    await pool.end();
  }
}

async function createTenantSchemaAndTables(
  db: ReturnType<typeof createDb>['db'],
  schemaName: string,
) {
  await db.execute(sql.raw(`CREATE SCHEMA IF NOT EXISTS "${schemaName}"`));
  await db.execute(
    sql.raw(`
    CREATE TABLE IF NOT EXISTS "${schemaName}".users (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid()
    );
    CREATE TABLE IF NOT EXISTS "${schemaName}".profiles (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      name text NOT NULL UNIQUE
    );
    CREATE TABLE IF NOT EXISTS "${schemaName}".tenant_config (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      key text NOT NULL UNIQUE,
      value jsonb NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS "${schemaName}".flow_builder_graphs (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      name text NOT NULL UNIQUE,
      definition jsonb NOT NULL DEFAULT '{"version":1,"nodes":[],"edges":[],"viewport":{"x":0,"y":0,"zoom":1}}'::jsonb,
      created_by uuid REFERENCES "${schemaName}".users(id) ON DELETE SET NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now()
    )
  `),
  );
  await db.execute(
    sql.raw(`
    CREATE TABLE IF NOT EXISTS "${schemaName}".flow_jobs (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      type text NOT NULL,
      graph_id uuid NOT NULL,
      user_id uuid NOT NULL,
      run_id uuid,
      input jsonb,
      status text NOT NULL DEFAULT 'pending',
      error text,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now()
    )
  `),
  );
  await db.execute(
    sql.raw(`
    CREATE TABLE IF NOT EXISTS "${schemaName}".inbox_tasks (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      run_id uuid NOT NULL,
      node_id text NOT NULL,
      assignee_user_id uuid NOT NULL,
      prompt text NOT NULL,
      fields jsonb NOT NULL,
      status text NOT NULL DEFAULT 'pending',
      input jsonb,
      created_at timestamptz NOT NULL DEFAULT now(),
      completed_at timestamptz
    )
  `),
  );
}

// The migrations name their tables without a schema, so they need a connection
// of its own with search_path pointing at the tenant schema. 0015 is
// idempotent; the others are applied only when their change is missing.
async function applyHomeMigrations(
  pool: ReturnType<typeof createDb>['pool'],
  schemaName: string,
) {
  const client = await pool.connect();
  try {
    await client.query(`SET search_path TO "${schemaName}"`);
    const missing = async (check: string) =>
      (await client.query<{ missing: boolean }>(check)).rows[0].missing;
    if (await missing(`SELECT to_regclass('llm_configs') IS NULL AS missing`)) {
      await client.query(readMigration('0007_add_llm_configs.sql'));
    }
    await client.query(readMigration('0015_flow_versions_agents.sql'));
    if (
      await missing(
        `SELECT NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'agents' AND column_name = 'llm_model') AS missing`,
      )
    ) {
      await client.query(readMigration('0016_agent_runtime.sql'));
    }
  } finally {
    client.release(true);
  }
}

/** Inserts a flow, which versions and agents must reference, and returns its id. */
export async function seedGraph(
  tenantDbFactory: TenantDbFactory,
  schemaName: string,
): Promise<string> {
  const db = tenantDbFactory.getTenantDb(schemaName);
  const key = Math.random().toString(36).slice(2, 7).padEnd(5, '0');
  const result = await db.execute<{ id: string }>(sql`
    INSERT INTO flow_builder_graphs (name, flow_key)
    VALUES (${`flow-${key}`}, ${`f${key}`})
    RETURNING id
  `);
  return result.rows[0].id;
}

export async function seedFlowJob(
  tenantDbFactory: TenantDbFactory,
  schemaName: string,
  overrides: Partial<typeof flowJobs.$inferInsert> = {},
) {
  const db = tenantDbFactory.getTenantDb(schemaName);
  const [row] = await db
    .insert(flowJobs)
    .values({
      type: 'run',
      graphId: overrides.graphId ?? '11111111-1111-1111-1111-111111111111',
      userId: overrides.userId ?? '22222222-2222-2222-2222-222222222222',
      status: 'pending',
      ...overrides,
    })
    .returning();
  return row;
}

export async function clearTenantSchema(
  tenantDbFactory: TenantDbFactory,
  schemaName: string,
) {
  const db = tenantDbFactory.getTenantDb(schemaName);
  await db.execute(sql`DELETE FROM inbox_tasks`);
  await db.execute(sql`DELETE FROM flow_jobs`);
  await db.execute(sql`DELETE FROM agents`);
  await db.execute(sql`DELETE FROM llm_configs`);
  await db.execute(sql`DELETE FROM flow_builder_graph_versions`);
  await db.execute(sql`DELETE FROM flow_builder_graphs`);
  await db.execute(sql`DELETE FROM profiles`);
  await db.execute(sql`DELETE FROM users`);
  await db.execute(sql`DELETE FROM tenant_config`);
}
