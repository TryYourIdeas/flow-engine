"use strict";
var __createBinding = (this && this.__createBinding) || (Object.create ? (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    var desc = Object.getOwnPropertyDescriptor(m, k);
    if (!desc || ("get" in desc ? !m.__esModule : desc.writable || desc.configurable)) {
      desc = { enumerable: true, get: function() { return m[k]; } };
    }
    Object.defineProperty(o, k2, desc);
}) : (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    o[k2] = m[k];
}));
var __setModuleDefault = (this && this.__setModuleDefault) || (Object.create ? (function(o, v) {
    Object.defineProperty(o, "default", { enumerable: true, value: v });
}) : function(o, v) {
    o["default"] = v;
});
var __decorate = (this && this.__decorate) || function (decorators, target, key, desc) {
    var c = arguments.length, r = c < 3 ? target : desc === null ? desc = Object.getOwnPropertyDescriptor(target, key) : desc, d;
    if (typeof Reflect === "object" && typeof Reflect.decorate === "function") r = Reflect.decorate(decorators, target, key, desc);
    else for (var i = decorators.length - 1; i >= 0; i--) if (d = decorators[i]) r = (c < 3 ? d(r) : c > 3 ? d(target, key, r) : d(target, key)) || r;
    return c > 3 && r && Object.defineProperty(target, key, r), r;
};
var __importStar = (this && this.__importStar) || (function () {
    var ownKeys = function(o) {
        ownKeys = Object.getOwnPropertyNames || function (o) {
            var ar = [];
            for (var k in o) if (Object.prototype.hasOwnProperty.call(o, k)) ar[ar.length] = k;
            return ar;
        };
        return ownKeys(o);
    };
    return function (mod) {
        if (mod && mod.__esModule) return mod;
        var result = {};
        if (mod != null) for (var k = ownKeys(mod), i = 0; i < k.length; i++) if (k[i] !== "default") __createBinding(result, mod, k[i]);
        __setModuleDefault(result, mod);
        return result;
    };
})();
var __metadata = (this && this.__metadata) || function (k, v) {
    if (typeof Reflect === "object" && typeof Reflect.metadata === "function") return Reflect.metadata(k, v);
};
var AgentLifecycleService_1;
Object.defineProperty(exports, "__esModule", { value: true });
exports.AgentLifecycleService = void 0;
exports.retryDelaySeconds = retryDelaySeconds;
const common_1 = require("@nestjs/common");
const drizzle_orm_1 = require("drizzle-orm");
const job_lease_1 = require("./job-lease");
const describe_cause_1 = require("../common/describe-cause");
const agent_keys_1 = require("../crypto/agent-keys");
const tenant_secret_1 = require("../crypto/tenant-secret");
const tenantSchema = __importStar(require("../db/schema/tenant"));
const registrar_client_1 = require("../iam/registrar-client");
const job_claim_service_1 = require("../jobs/job-claim.service");
const { agents, graphVersions, tenantConfig } = tenantSchema;
const REGISTRAR_TOKEN_KEY = 'iam_registrar_token';
const RETIRE_REASON = 'flow version retired';
const ABANDON_REASON = 'flow publish abandoned';
const HEARTBEAT_MS = 30_000;
const BACKOFF_BASE_SECONDS = 30;
const BACKOFF_MAX_SECONDS = 600;
function retryDelaySeconds(attempt) {
    return Math.min(2 ** attempt * BACKOFF_BASE_SECONDS, BACKOFF_MAX_SECONDS);
}
class LifecycleError extends Error {
    permanent;
    agent;
    constructor(message, permanent, agent) {
        super(message);
        this.permanent = permanent;
        this.agent = agent;
        this.name = 'LifecycleError';
    }
}
function iamAgentId(agent) {
    return `${agent.iamName}-v${agent.graphVersion}-0-0`;
}
const versionIs = (graphId, version) => (0, drizzle_orm_1.and)((0, drizzle_orm_1.eq)(graphVersions.graphId, graphId), (0, drizzle_orm_1.eq)(graphVersions.version, version));
const agentsOf = (graphId, version) => (0, drizzle_orm_1.and)((0, drizzle_orm_1.eq)(agents.graphId, graphId), (0, drizzle_orm_1.eq)(agents.graphVersion, version));
async function readVersion(db, graphId, version) {
    const [row] = await db
        .select({ status: graphVersions.status })
        .from(graphVersions)
        .where(versionIs(graphId, version));
    const graph = await db.execute((0, drizzle_orm_1.sql) `
    SELECT archived_at IS NOT NULL AS archived
    FROM flow_builder_graphs WHERE id = ${graphId}
  `);
    return {
        status: row?.status,
        archived: graph.rows[0]?.archived ?? false,
    };
}
async function lockVersion(tx, graphId, version) {
    await tx.execute((0, drizzle_orm_1.sql) `
    SELECT 1 FROM flow_builder_graphs WHERE id = ${graphId} FOR NO KEY UPDATE
  `);
    await tx.execute((0, drizzle_orm_1.sql) `
    SELECT 1 FROM flow_builder_graph_versions
    WHERE graph_id = ${graphId} AND version = ${version} FOR NO KEY UPDATE
  `);
    return readVersion(tx, graphId, version);
}
async function endJob(tx, jobId, status, error = null) {
    await tx.execute((0, drizzle_orm_1.sql) `
    UPDATE flow_jobs SET status = ${status}, error = ${error}, updated_at = clock_timestamp()
    WHERE id = ${jobId}
  `);
}
let AgentLifecycleService = AgentLifecycleService_1 = class AgentLifecycleService {
    tenantDbFactory;
    tenantRegistry;
    iam;
    config;
    options;
    logger = new common_1.Logger(AgentLifecycleService_1.name);
    constructor(tenantDbFactory, tenantRegistry, iam, config, options = {}) {
        this.tenantDbFactory = tenantDbFactory;
        this.tenantRegistry = tenantRegistry;
        this.iam = iam;
        this.config = config;
        this.options = options;
    }
    async process(job) {
        const label = `id=${job.id} type=${job.type} schema=${job.schemaName}`;
        let lease;
        try {
            lease = new job_lease_1.JobLease(this.tenantDbFactory, job.schemaName, job.id);
            const acquired = await lease.acquire();
            if (!acquired) {
                this.logger.warn(`lifecycle job is no longer running: ${label}`);
                return;
            }
            lease.startHeartbeat(this.options.heartbeatMs ?? HEARTBEAT_MS);
            await this.attempt(job, lease, acquired);
        }
        catch (err) {
            if (err instanceof job_lease_1.LeaseLostError) {
                this.logger.warn(`lifecycle job taken over elsewhere: ${label}`);
                return;
            }
            this.logError(`lifecycle job left to its lease: ${label}`, err);
        }
        finally {
            lease?.stopHeartbeat();
        }
    }
    async attempt(job, lease, acquired) {
        const input = job.input;
        const { graphId, version } = input ?? {};
        if (typeof graphId !== 'string' || typeof version !== 'number') {
            this.logger.error(`job ${job.id} has no graphId and version`);
            await lease.write((tx) => endJob(tx, job.id, 'failed', 'invalid job input'));
            return;
        }
        const ctx = {
            job,
            graphId,
            version,
            lease,
            attempt: acquired.attempt,
        };
        try {
            const maxAttempts = this.maxAttempts(job.type);
            if (ctx.attempt > maxAttempts) {
                throw new LifecycleError(`gave up after ${maxAttempts} attempts${acquired.previousError ? `: ${acquired.previousError}` : ''}`, true);
            }
            if (job.type === 'publish')
                await this.publish(ctx);
            else if (job.type === 'cleanup')
                await this.cleanup(ctx);
            else if (job.type === 'retire')
                await this.retire(ctx);
            else
                throw new LifecycleError(`unknown job type '${job.type}'`, true);
        }
        catch (err) {
            if (err instanceof job_lease_1.LeaseLostError)
                throw err;
            await this.handleFailure(ctx, err);
        }
    }
    async publish(ctx) {
        const { graphId, version } = ctx;
        const state = await readVersion(this.db(ctx), graphId, version);
        if (state.status === 'published' || state.status === 'deprecated') {
            return this.finish(ctx, 'completed');
        }
        if (state.status !== 'publishing') {
            return this.finish(ctx, 'failed', `nothing to publish: the version is ${state.status ?? 'gone'}`);
        }
        const pending = (await this.listAgents(ctx)).filter((agent) => agent.status !== 'registered');
        if (pending.length > 0) {
            const token = await this.registrarToken(ctx);
            const tenantSlug = await this.tenantSlug(ctx.job.schemaName);
            for (const agent of pending) {
                await this.assertStillPublishing(ctx);
                await this.register(ctx, token, tenantSlug, agent);
            }
        }
        await this.finalizePublish(ctx);
    }
    async assertStillPublishing(ctx) {
        const state = await readVersion(this.db(ctx), ctx.graphId, ctx.version);
        if (state.archived) {
            throw new LifecycleError('the flow was archived while publishing', true);
        }
        if (state.status !== 'publishing') {
            throw new LifecycleError('the version is no longer publishing', true);
        }
    }
    async register(ctx, token, tenantSlug, agent) {
        if (agent.status === 'retiring' || agent.status === 'retired') {
            throw new LifecycleError('the agent was retired', true, agent);
        }
        const { publicJwk } = (0, agent_keys_1.deriveAgentKey)({
            master: this.config.agentKeyMasterSecret,
            tenantSlug,
            iamName: agent.iamName,
            graphVersion: agent.graphVersion,
            keyVersion: agent.keyVersion,
        });
        const kid = (0, agent_keys_1.keyId)(publicJwk);
        await ctx.lease.write(async (tx) => {
            const marked = await tx
                .update(agents)
                .set({ kid, publicJwk })
                .where((0, drizzle_orm_1.and)((0, drizzle_orm_1.eq)(agents.id, agent.id), (0, drizzle_orm_1.inArray)(agents.status, ['pending', 'failed'])))
                .returning({ id: agents.id });
            if (marked.length === 0) {
                throw new LifecycleError('the agent changed meanwhile', false, agent);
            }
        });
        let registered;
        try {
            registered = await this.registerInIam(ctx, token, agent, publicJwk, kid);
        }
        catch (err) {
            if (!(err instanceof registrar_client_1.IamCallError))
                throw err;
            throw new LifecycleError(err.message, !err.transient, agent);
        }
        await ctx.lease.write(async (tx) => {
            await tx
                .update(agents)
                .set({
                agentId: registered.agentId,
                subject: registered.subject,
                kid,
                publicJwk,
                status: 'registered',
                registeredAt: (0, drizzle_orm_1.sql) `now()`,
                retiredAt: null,
                error: null,
            })
                .where((0, drizzle_orm_1.eq)(agents.id, agent.id));
        });
        this.logger.log(`agent registered: schema=${ctx.job.schemaName} agentId=${registered.agentId} kid=${kid}`);
    }
    async registerInIam(ctx, token, agent, publicKey, kid) {
        const refused = (reason) => new LifecycleError(reason, true, agent);
        await ctx.lease.renew();
        try {
            const answer = await this.iam.registerAgent(token, {
                name: agent.iamName,
                version: `${agent.graphVersion}.0.0`,
                publicKey,
                applications: agent.appIds,
            });
            if (answer.kid !== kid) {
                throw refused('iam holds a newer key that this engine did not create');
            }
            return answer;
        }
        catch (err) {
            if (!(err instanceof registrar_client_1.IamCallError))
                throw err;
            if (err.status !== 409) {
                await this.forgetRefusedKey(ctx, agent, err);
                throw err;
            }
        }
        await ctx.lease.renew();
        const existing = await this.iam.getAgent(token, iamAgentId(agent));
        if (!existing) {
            throw refused('iam refused it: the identity is held by another client');
        }
        if (existing.kid === null) {
            throw refused('it is already registered and all its keys are revoked');
        }
        if (existing.kid !== kid) {
            throw refused('it is already registered with a different key');
        }
        await ctx.lease.renew();
        await this.iam.setApplications(token, existing.agentId, agent.appIds);
        return { agentId: existing.agentId, subject: existing.subject, kid };
    }
    async forgetRefusedKey(ctx, agent, err) {
        const refused = !err.transient &&
            (err.status === null || (err.status >= 400 && err.status < 500));
        if (!refused || agent.kid !== null)
            return;
        await ctx.lease.write(async (tx) => {
            await tx
                .update(agents)
                .set({ kid: null, publicJwk: null })
                .where((0, drizzle_orm_1.eq)(agents.id, agent.id));
        });
    }
    async finalizePublish(ctx) {
        const { graphId, version, job } = ctx;
        const outcome = await ctx.lease.write(async (tx) => {
            const state = await lockVersion(tx, graphId, version);
            if (state.archived) {
                throw new LifecycleError('the flow was archived while publishing', true);
            }
            if (state.status !== 'publishing') {
                throw new LifecycleError('the version is no longer publishing', true);
            }
            const rows = await tx
                .select({ status: agents.status })
                .from(agents)
                .where(agentsOf(graphId, version));
            if (rows.some((row) => row.status !== 'registered')) {
                throw new LifecycleError('the agents changed while publishing', false);
            }
            const [previous] = await tx
                .update(graphVersions)
                .set({
                status: 'deprecated',
                deprecatedAt: (0, drizzle_orm_1.sql) `now()`,
                updatedAt: (0, drizzle_orm_1.sql) `now()`,
            })
                .where((0, drizzle_orm_1.and)((0, drizzle_orm_1.eq)(graphVersions.graphId, graphId), (0, drizzle_orm_1.eq)(graphVersions.status, 'published')))
                .returning({ version: graphVersions.version });
            await tx
                .update(graphVersions)
                .set({
                status: 'published',
                publishError: null,
                publishedAt: (0, drizzle_orm_1.sql) `now()`,
                publishedBy: (0, drizzle_orm_1.sql) `COALESCE(${graphVersions.publishedBy}, (SELECT id FROM users WHERE id = ${job.userId}))`,
                updatedAt: (0, drizzle_orm_1.sql) `now()`,
            })
                .where(versionIs(graphId, version));
            await endJob(tx, job.id, 'completed');
            const retiring = previous
                ? await (0, job_claim_service_1.enqueueRetireIfIdle)(tx, graphId, previous.version, job.userId)
                : false;
            return { previous: previous?.version, retiring };
        });
        this.logger.log(`version published: schema=${job.schemaName} graphId=${graphId} version=${version} deprecated=${outcome.previous ?? 'none'} retireQueued=${outcome.retiring}`);
    }
    async cleanup(ctx) {
        const { graphId, version } = ctx;
        const { status } = await readVersion(this.db(ctx), graphId, version);
        if (status === undefined || status === 'draft') {
            return this.finish(ctx, 'completed');
        }
        if (status !== 'publish_failed') {
            return this.finish(ctx, 'failed', `nothing cleaned up: the version is ${status}`);
        }
        const inIam = (await this.listAgents(ctx)).filter((agent) => agent.agentId !== null || agent.kid !== null);
        await this.forEachAgent(ctx, inIam, async (token, agent) => {
            await ctx.lease.write(async (tx) => {
                await tx
                    .update(agents)
                    .set({ status: 'pending' })
                    .where((0, drizzle_orm_1.and)((0, drizzle_orm_1.eq)(agents.id, agent.id), (0, drizzle_orm_1.eq)(agents.status, 'registered')));
            });
            await this.removeFromIam(ctx, token, agent);
            await ctx.lease.write(async (tx) => {
                await tx
                    .update(agents)
                    .set({
                    agentId: null,
                    subject: null,
                    kid: null,
                    publicJwk: null,
                    registeredAt: null,
                })
                    .where((0, drizzle_orm_1.eq)(agents.id, agent.id));
            });
        });
        await ctx.lease.write(async (tx) => {
            const state = await lockVersion(tx, graphId, version);
            if (state.status !== 'publish_failed') {
                throw new LifecycleError('the version changed while cleaning up', false);
            }
            const recorded = await tx
                .select({ id: agents.id })
                .from(agents)
                .where((0, drizzle_orm_1.and)(agentsOf(graphId, version), (0, drizzle_orm_1.or)((0, drizzle_orm_1.isNotNull)(agents.agentId), (0, drizzle_orm_1.isNotNull)(agents.kid))));
            if (recorded.length > 0) {
                throw new LifecycleError('the agents changed while cleaning up', false);
            }
            await tx.delete(agents).where(agentsOf(graphId, version));
            await tx
                .update(graphVersions)
                .set({ status: 'draft', publishError: null, updatedAt: (0, drizzle_orm_1.sql) `now()` })
                .where(versionIs(graphId, version));
            await endJob(tx, ctx.job.id, 'completed');
        });
        this.logger.log(`publish abandoned: schema=${ctx.job.schemaName} graphId=${graphId} version=${version} removed=${inIam.length}`);
    }
    async removeFromIam(ctx, token, agent) {
        await ctx.lease.renew();
        if (agent.agentId !== null) {
            await this.iam.removeAgent(token, agent.agentId);
            return;
        }
        const agentId = iamAgentId(agent);
        const revoked = await this.iam.revokeKey(token, agentId, agent.kid, ABANDON_REASON);
        if (revoked === 'already')
            return;
        await ctx.lease.renew();
        await this.iam.removeAgent(token, agentId);
    }
    async retire(ctx) {
        const { graphId, version } = ctx;
        const state = await readVersion(this.db(ctx), graphId, version);
        if (state.status === undefined)
            return this.finish(ctx, 'completed');
        if (state.status !== 'deprecated' && !state.archived) {
            return this.finish(ctx, 'failed', `nothing retired: the version is ${state.status} and the flow is not archived`);
        }
        await ctx.lease.write(async (tx) => {
            await tx
                .update(agents)
                .set({ status: 'retiring' })
                .where((0, drizzle_orm_1.and)(agentsOf(graphId, version), (0, drizzle_orm_1.ne)(agents.status, 'retired')));
        });
        const retiring = (await this.listAgents(ctx)).filter((agent) => agent.status !== 'retired');
        const withoutKey = retiring.filter((agent) => agent.kid === null);
        for (const agent of withoutKey)
            await this.markRetired(ctx, agent);
        const withKey = retiring.filter((agent) => agent.kid !== null);
        await this.forEachAgent(ctx, withKey, async (token, agent) => {
            await ctx.lease.renew();
            await this.iam.revokeKey(token, agent.agentId ?? iamAgentId(agent), agent.kid, RETIRE_REASON);
            await this.markRetired(ctx, agent);
        });
        await ctx.lease.write(async (tx) => {
            const left = await tx
                .select({ id: agents.id })
                .from(agents)
                .where((0, drizzle_orm_1.and)(agentsOf(graphId, version), (0, drizzle_orm_1.ne)(agents.status, 'retired')));
            if (left.length > 0) {
                throw new LifecycleError('the agents changed while retiring', false);
            }
            await endJob(tx, ctx.job.id, 'completed');
        });
        this.logger.log(`agents retired: schema=${ctx.job.schemaName} graphId=${graphId} version=${version} count=${retiring.length}`);
    }
    async markRetired(ctx, agent) {
        await ctx.lease.write(async (tx) => {
            await tx
                .update(agents)
                .set({ status: 'retired', retiredAt: (0, drizzle_orm_1.sql) `now()`, error: null })
                .where((0, drizzle_orm_1.and)((0, drizzle_orm_1.eq)(agents.id, agent.id), (0, drizzle_orm_1.or)((0, drizzle_orm_1.and)((0, drizzle_orm_1.isNull)(agents.agentId), (0, drizzle_orm_1.isNull)(agents.kid)), (0, drizzle_orm_1.and)((0, drizzle_orm_1.sql) `${agents.agentId} IS NOT DISTINCT FROM ${agent.agentId}`, (0, drizzle_orm_1.sql) `${agents.kid} IS NOT DISTINCT FROM ${agent.kid}`))));
        });
    }
    async forEachAgent(ctx, list, act) {
        if (list.length === 0)
            return;
        const token = await this.registrarToken(ctx);
        const failures = [];
        for (const agent of list) {
            try {
                await act(token, agent);
            }
            catch (err) {
                if (!(err instanceof registrar_client_1.IamCallError))
                    throw err;
                failures.push(`agent "${agent.name}": ${err.message}`);
                await ctx.lease.write(async (tx) => {
                    await tx
                        .update(agents)
                        .set({ error: err.message })
                        .where((0, drizzle_orm_1.eq)(agents.id, agent.id));
                });
            }
        }
        if (failures.length > 0) {
            throw new LifecycleError(failures.join('; '), false);
        }
    }
    maxAttempts(type) {
        return type === 'retire'
            ? this.config.lifecycleRetireMaxAttempts
            : this.config.lifecycleMaxAttempts;
    }
    async handleFailure(ctx, err) {
        const { job, graphId, version, attempt } = ctx;
        const known = err instanceof LifecycleError ? err : undefined;
        const reason = known
            ? known.message
            : 'internal engine error (see the engine log)';
        const message = known?.agent
            ? `agent "${known.agent.name}": ${reason}`
            : reason;
        if (!known)
            this.logError(`lifecycle job ${job.id} failed`, err);
        const maxAttempts = this.maxAttempts(job.type);
        const terminal = attempt >= maxAttempts ||
            (job.type === 'publish' && (known?.permanent ?? false));
        const delay = retryDelaySeconds(attempt);
        await ctx.lease.write(async (tx) => {
            const state = terminal && job.type !== 'retire'
                ? await lockVersion(tx, graphId, version)
                : undefined;
            if (known?.agent) {
                await tx
                    .update(agents)
                    .set({ error: reason, ...(terminal ? { status: 'failed' } : {}) })
                    .where((0, drizzle_orm_1.and)((0, drizzle_orm_1.eq)(agents.id, known.agent.id), (0, drizzle_orm_1.inArray)(agents.status, ['pending', 'failed'])));
            }
            if (!terminal) {
                await tx.execute((0, drizzle_orm_1.sql) `
          UPDATE flow_jobs
          SET status = 'pending', error = ${message}, updated_at = clock_timestamp(),
              run_after = now() + make_interval(secs => ${delay})
          WHERE id = ${job.id}
        `);
                return;
            }
            if (job.type === 'publish') {
                await tx
                    .update(graphVersions)
                    .set({
                    status: 'publish_failed',
                    publishError: message,
                    updatedAt: (0, drizzle_orm_1.sql) `now()`,
                })
                    .where((0, drizzle_orm_1.and)(versionIs(graphId, version), (0, drizzle_orm_1.eq)(graphVersions.status, 'publishing')));
                if (state?.archived)
                    await this.queueRetire(tx, ctx);
            }
            else if (job.type === 'cleanup') {
                await tx
                    .update(graphVersions)
                    .set({
                    publishError: `abandoning the publish failed: ${message}`,
                    updatedAt: (0, drizzle_orm_1.sql) `now()`,
                })
                    .where((0, drizzle_orm_1.and)(versionIs(graphId, version), (0, drizzle_orm_1.eq)(graphVersions.status, 'publish_failed')));
            }
            await endJob(tx, job.id, 'failed', message);
        });
        const line = `lifecycle job ${terminal ? 'failed' : `will retry in ${delay}s`}: id=${job.id} type=${job.type} schema=${job.schemaName} graphId=${graphId} version=${version} attempt=${attempt}/${maxAttempts}: ${message}`;
        if (terminal)
            this.logger.error(line);
        else
            this.logger.warn(line);
    }
    async queueRetire(tx, ctx) {
        const { graphId, version, job } = ctx;
        const input = JSON.stringify({ graphId, version });
        await tx.execute((0, drizzle_orm_1.sql) `
      INSERT INTO flow_jobs (type, graph_id, graph_version, user_id, input)
      SELECT 'retire', ${graphId}::uuid, ${version}::integer, ${job.userId}::uuid, ${input}::jsonb
      WHERE EXISTS (
        SELECT 1 FROM agents
        WHERE graph_id = ${graphId} AND graph_version = ${version}
          AND kid IS NOT NULL AND status <> 'retired'
      ) AND NOT EXISTS (
        SELECT 1 FROM flow_jobs
        WHERE graph_id = ${graphId} AND graph_version = ${version}
          AND type = 'retire' AND status = 'pending'
      )
    `);
    }
    finish(ctx, status, error) {
        const line = `lifecycle job ${status} with nothing to do: id=${ctx.job.id} type=${ctx.job.type} schema=${ctx.job.schemaName} graphId=${ctx.graphId} version=${ctx.version}`;
        if (error)
            this.logger.warn(`${line}: ${error}`);
        else
            this.logger.log(line);
        return ctx.lease.write((tx) => endJob(tx, ctx.job.id, status, error));
    }
    db(ctx) {
        return this.tenantDbFactory.getTenantDb(ctx.job.schemaName);
    }
    listAgents(ctx) {
        return this.db(ctx)
            .select()
            .from(agents)
            .where(agentsOf(ctx.graphId, ctx.version))
            .orderBy((0, drizzle_orm_1.asc)(agents.name));
    }
    async tenantSlug(schemaName) {
        const slug = await this.tenantRegistry.findSlug(schemaName);
        if (!slug) {
            throw new LifecycleError('the tenant is not registered', true);
        }
        return slug;
    }
    async registrarToken(ctx) {
        const [row] = await this.db(ctx)
            .select({ value: tenantConfig.value })
            .from(tenantConfig)
            .where((0, drizzle_orm_1.eq)(tenantConfig.key, REGISTRAR_TOKEN_KEY));
        const stored = row?.value.token;
        if (typeof stored !== 'string' || !stored) {
            throw new LifecycleError('no registrar token', true);
        }
        try {
            return (0, tenant_secret_1.decryptTenantSecret)(stored, this.config.tenantSecretKey);
        }
        catch {
            throw new LifecycleError('the registrar token cannot be decrypted', true);
        }
    }
    logError(context, err) {
        this.logger.error(`${context}: ${err instanceof Error ? err.message : String(err)}${(0, describe_cause_1.describeCause)(err)}`, err instanceof Error ? err.stack : undefined);
    }
};
exports.AgentLifecycleService = AgentLifecycleService;
exports.AgentLifecycleService = AgentLifecycleService = AgentLifecycleService_1 = __decorate([
    (0, common_1.Injectable)(),
    __metadata("design:paramtypes", [Function, Function, Function, Object, Object])
], AgentLifecycleService);
//# sourceMappingURL=agent-lifecycle.service.js.map