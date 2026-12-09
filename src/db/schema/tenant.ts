import {
  pgTable,
  uuid,
  text,
  jsonb,
  timestamp,
  integer,
  primaryKey,
} from 'drizzle-orm/pg-core';
import { JOB_TYPES } from '../../jobs/job.types';

// Hand-maintained mirror of the relevant slice of home's own
// server/db/schema/tenant.ts - these tables are owned and migrated by home
// (see docs/architecture/ADR/0008-shared-multi-tenant-database.md and
// home's ADR-0008), never by flow-engine. Keep this in sync by hand if that
// schema changes. Only columns are mirrored: constraints, indexes and foreign
// keys live in home's migrations.

export const flowJobs = pgTable('flow_jobs', {
  id: uuid('id').primaryKey().defaultRandom(),
  type: text('type', { enum: JOB_TYPES }).notNull(),
  graphId: uuid('graph_id').notNull(),
  // NULL only for rows created before flow versions existed.
  graphVersion: integer('graph_version'),
  userId: uuid('user_id').notNull(),
  runId: uuid('run_id'),
  input: jsonb('input'),
  status: text('status', {
    enum: ['pending', 'running', 'waiting', 'completed', 'failed'],
  })
    .notNull()
    .default('pending'),
  error: text('error'),
  attempts: integer('attempts').notNull().default(0),
  // Backoff for lifecycle job retries.
  runAfter: timestamp('run_after', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true })
    .notNull()
    .defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true })
    .notNull()
    .defaultNow(),
});

export interface InboxTaskFieldRow {
  key: string;
  label: string;
  type: 'string' | 'number' | 'boolean' | 'object' | 'array' | 'messages';
  required: boolean;
  helpText?: string;
}

export const inboxTasks = pgTable('inbox_tasks', {
  id: uuid('id').primaryKey().defaultRandom(),
  runId: uuid('run_id').notNull(),
  nodeId: text('node_id').notNull(),
  assigneeUserId: uuid('assignee_user_id').notNull(),
  prompt: text('prompt').notNull(),
  fields: jsonb('fields').$type<InboxTaskFieldRow[]>().notNull(),
  status: text('status', { enum: ['pending', 'completed'] })
    .notNull()
    .default('pending'),
  input: jsonb('input'),
  createdAt: timestamp('created_at', { withTimezone: true })
    .notNull()
    .defaultNow(),
  completedAt: timestamp('completed_at', { withTimezone: true }),
});

export const GRAPH_VERSION_STATUSES = [
  'draft',
  'publishing',
  'publish_failed',
  'published',
  'deprecated',
] as const;
export type GraphVersionStatus = (typeof GRAPH_VERSION_STATUSES)[number];

export const graphVersions = pgTable(
  'flow_builder_graph_versions',
  {
    graphId: uuid('graph_id').notNull(),
    version: integer('version').notNull(),
    status: text('status', { enum: GRAPH_VERSION_STATUSES }).notNull(),
    definition: jsonb('definition').$type<Record<string, unknown>>().notNull(),
    publishError: text('publish_error'),
    createdBy: uuid('created_by'),
    publishedBy: uuid('published_by'),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    publishedAt: timestamp('published_at', { withTimezone: true }),
    deprecatedAt: timestamp('deprecated_at', { withTimezone: true }),
  },
  (t) => [primaryKey({ columns: [t.graphId, t.version] })],
);

export const FLOW_AGENT_STATUSES = [
  'pending',
  'registered',
  'retiring',
  'retired',
  'failed',
] as const;
export type FlowAgentStatus = (typeof FLOW_AGENT_STATUSES)[number];

// Agents registered in iam for the Agent nodes of a flow version.
export const agents = pgTable('agents', {
  id: uuid('id').primaryKey().defaultRandom(),
  graphId: uuid('graph_id').notNull(),
  graphVersion: integer('graph_version').notNull(),
  nodeId: text('node_id').notNull(),
  name: text('name').notNull(),
  iamName: text('iam_name').notNull(),
  description: text('description').notNull(),
  profileId: uuid('profile_id'),
  profileName: text('profile_name').notNull(),
  appIds: text('app_ids').array().notNull().default([]),
  // What the agent runs with, recorded by home at publish (migration 0016). Null for agents published before.
  promptId: uuid('prompt_id'),
  promptVersion: integer('prompt_version'),
  llmConfigId: uuid('llm_config_id'),
  // Null means the provider's default endpoint.
  llmBaseUrl: text('llm_base_url'),
  llmModel: text('llm_model'),
  status: text('status', { enum: FLOW_AGENT_STATUSES }).notNull(),
  agentId: text('agent_id'),
  subject: text('subject'),
  kid: text('kid'),
  publicJwk: jsonb('public_jwk').$type<Record<string, unknown>>(),
  keyVersion: integer('key_version').notNull().default(1),
  error: text('error'),
  createdAt: timestamp('created_at', { withTimezone: true })
    .notNull()
    .defaultNow(),
  registeredAt: timestamp('registered_at', { withTimezone: true }),
  retiredAt: timestamp('retired_at', { withTimezone: true }),
});

// home's model configurations (read only here): the key is encrypted in home's tenant secret format.
export const llmConfigs = pgTable('llm_configs', {
  id: uuid('id').primaryKey().defaultRandom(),
  name: text('name').notNull().unique(),
  provider: text('provider', { enum: ['anthropic'] })
    .notNull()
    .default('anthropic'),
  baseUrl: text('base_url'),
  model: text('model').notNull(),
  encryptedApiKey: text('encrypted_api_key').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true })
    .notNull()
    .defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true })
    .notNull()
    .defaultNow(),
});

export const tenantConfig = pgTable('tenant_config', {
  id: uuid('id').primaryKey().defaultRandom(),
  key: text('key').notNull().unique(),
  value: jsonb('value').$type<Record<string, unknown>>().notNull(),
  createdAt: timestamp('created_at', { withTimezone: true })
    .notNull()
    .defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true })
    .notNull()
    .defaultNow(),
});
