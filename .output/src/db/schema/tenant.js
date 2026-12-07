"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.tenantConfig = exports.agents = exports.FLOW_AGENT_STATUSES = exports.graphVersions = exports.GRAPH_VERSION_STATUSES = exports.inboxTasks = exports.flowJobs = void 0;
const pg_core_1 = require("drizzle-orm/pg-core");
const job_types_1 = require("../../jobs/job.types");
exports.flowJobs = (0, pg_core_1.pgTable)('flow_jobs', {
    id: (0, pg_core_1.uuid)('id').primaryKey().defaultRandom(),
    type: (0, pg_core_1.text)('type', { enum: job_types_1.JOB_TYPES }).notNull(),
    graphId: (0, pg_core_1.uuid)('graph_id').notNull(),
    graphVersion: (0, pg_core_1.integer)('graph_version'),
    userId: (0, pg_core_1.uuid)('user_id').notNull(),
    runId: (0, pg_core_1.uuid)('run_id'),
    input: (0, pg_core_1.jsonb)('input'),
    status: (0, pg_core_1.text)('status', {
        enum: ['pending', 'running', 'waiting', 'completed', 'failed'],
    })
        .notNull()
        .default('pending'),
    error: (0, pg_core_1.text)('error'),
    attempts: (0, pg_core_1.integer)('attempts').notNull().default(0),
    runAfter: (0, pg_core_1.timestamp)('run_after', { withTimezone: true }),
    createdAt: (0, pg_core_1.timestamp)('created_at', { withTimezone: true })
        .notNull()
        .defaultNow(),
    updatedAt: (0, pg_core_1.timestamp)('updated_at', { withTimezone: true })
        .notNull()
        .defaultNow(),
});
exports.inboxTasks = (0, pg_core_1.pgTable)('inbox_tasks', {
    id: (0, pg_core_1.uuid)('id').primaryKey().defaultRandom(),
    runId: (0, pg_core_1.uuid)('run_id').notNull(),
    nodeId: (0, pg_core_1.text)('node_id').notNull(),
    assigneeUserId: (0, pg_core_1.uuid)('assignee_user_id').notNull(),
    prompt: (0, pg_core_1.text)('prompt').notNull(),
    fields: (0, pg_core_1.jsonb)('fields').$type().notNull(),
    status: (0, pg_core_1.text)('status', { enum: ['pending', 'completed'] })
        .notNull()
        .default('pending'),
    input: (0, pg_core_1.jsonb)('input'),
    createdAt: (0, pg_core_1.timestamp)('created_at', { withTimezone: true })
        .notNull()
        .defaultNow(),
    completedAt: (0, pg_core_1.timestamp)('completed_at', { withTimezone: true }),
});
exports.GRAPH_VERSION_STATUSES = [
    'draft',
    'publishing',
    'publish_failed',
    'published',
    'deprecated',
];
exports.graphVersions = (0, pg_core_1.pgTable)('flow_builder_graph_versions', {
    graphId: (0, pg_core_1.uuid)('graph_id').notNull(),
    version: (0, pg_core_1.integer)('version').notNull(),
    status: (0, pg_core_1.text)('status', { enum: exports.GRAPH_VERSION_STATUSES }).notNull(),
    definition: (0, pg_core_1.jsonb)('definition').$type().notNull(),
    publishError: (0, pg_core_1.text)('publish_error'),
    createdBy: (0, pg_core_1.uuid)('created_by'),
    publishedBy: (0, pg_core_1.uuid)('published_by'),
    createdAt: (0, pg_core_1.timestamp)('created_at', { withTimezone: true })
        .notNull()
        .defaultNow(),
    updatedAt: (0, pg_core_1.timestamp)('updated_at', { withTimezone: true })
        .notNull()
        .defaultNow(),
    publishedAt: (0, pg_core_1.timestamp)('published_at', { withTimezone: true }),
    deprecatedAt: (0, pg_core_1.timestamp)('deprecated_at', { withTimezone: true }),
}, (t) => [(0, pg_core_1.primaryKey)({ columns: [t.graphId, t.version] })]);
exports.FLOW_AGENT_STATUSES = [
    'pending',
    'registered',
    'retiring',
    'retired',
    'failed',
];
exports.agents = (0, pg_core_1.pgTable)('agents', {
    id: (0, pg_core_1.uuid)('id').primaryKey().defaultRandom(),
    graphId: (0, pg_core_1.uuid)('graph_id').notNull(),
    graphVersion: (0, pg_core_1.integer)('graph_version').notNull(),
    nodeId: (0, pg_core_1.text)('node_id').notNull(),
    name: (0, pg_core_1.text)('name').notNull(),
    iamName: (0, pg_core_1.text)('iam_name').notNull(),
    description: (0, pg_core_1.text)('description').notNull(),
    profileId: (0, pg_core_1.uuid)('profile_id'),
    profileName: (0, pg_core_1.text)('profile_name').notNull(),
    appIds: (0, pg_core_1.text)('app_ids').array().notNull().default([]),
    status: (0, pg_core_1.text)('status', { enum: exports.FLOW_AGENT_STATUSES }).notNull(),
    agentId: (0, pg_core_1.text)('agent_id'),
    subject: (0, pg_core_1.text)('subject'),
    kid: (0, pg_core_1.text)('kid'),
    publicJwk: (0, pg_core_1.jsonb)('public_jwk').$type(),
    keyVersion: (0, pg_core_1.integer)('key_version').notNull().default(1),
    error: (0, pg_core_1.text)('error'),
    createdAt: (0, pg_core_1.timestamp)('created_at', { withTimezone: true })
        .notNull()
        .defaultNow(),
    registeredAt: (0, pg_core_1.timestamp)('registered_at', { withTimezone: true }),
    retiredAt: (0, pg_core_1.timestamp)('retired_at', { withTimezone: true }),
});
exports.tenantConfig = (0, pg_core_1.pgTable)('tenant_config', {
    id: (0, pg_core_1.uuid)('id').primaryKey().defaultRandom(),
    key: (0, pg_core_1.text)('key').notNull().unique(),
    value: (0, pg_core_1.jsonb)('value').$type().notNull(),
    createdAt: (0, pg_core_1.timestamp)('created_at', { withTimezone: true })
        .notNull()
        .defaultNow(),
    updatedAt: (0, pg_core_1.timestamp)('updated_at', { withTimezone: true })
        .notNull()
        .defaultNow(),
});
//# sourceMappingURL=tenant.js.map