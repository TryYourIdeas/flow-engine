import { Injectable, Logger } from '@nestjs/common';
import {
  and,
  asc,
  eq,
  inArray,
  isNotNull,
  isNull,
  ne,
  or,
  sql,
} from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import { JobLease, LeaseLostError, type TenantTx } from './job-lease';
import { describeCause } from '../common/describe-cause';
import type { EngineConfig } from '../config/config';
import { deriveAgentKey, keyId, type AgentKey } from '../crypto/agent-keys';
import { decryptTenantSecret } from '../crypto/tenant-secret';
import * as tenantSchema from '../db/schema/tenant';
import type { TenantDbFactory } from '../db/tenantDb';
import {
  IamCallError,
  type IamRegistrarClient,
  type RegisteredAgent,
} from '../iam/registrar-client';
import { enqueueRetireIfIdle } from '../jobs/job-claim.service';
import type { ClaimedJob, LifecycleJobInput } from '../jobs/job.types';
import type { TenantRegistryService } from '../tenants/tenant-registry.service';

const { agents, graphVersions, tenantConfig } = tenantSchema;
type FlowAgent = typeof agents.$inferSelect;
type TenantDb = NodePgDatabase<typeof tenantSchema>;

const REGISTRAR_TOKEN_KEY = 'iam_registrar_token';
const RETIRE_REASON = 'flow version retired';
const ABANDON_REASON = 'flow publish abandoned';
// Well inside both the 5 minute lease and the one minute renewal interval.
const HEARTBEAT_MS = 30_000;
const BACKOFF_BASE_SECONDS = 30;
const BACKOFF_MAX_SECONDS = 600;

export function retryDelaySeconds(attempt: number): number {
  return Math.min(2 ** attempt * BACKOFF_BASE_SECONDS, BACKOFF_MAX_SECONDS);
}

type LifecycleConfig = Pick<
  EngineConfig,
  | 'agentKeyMasterSecret'
  | 'tenantSecretKey'
  | 'lifecycleMaxAttempts'
  | 'lifecycleRetireMaxAttempts'
>;

/**
 * A failure with a reason safe to store and show: no secret, no SQL.
 * `permanent` means that trying again cannot succeed.
 */
class LifecycleError extends Error {
  constructor(
    message: string,
    readonly permanent: boolean,
    /** The agent the failure is about, if it is about one. */
    readonly agent?: Pick<FlowAgent, 'id' | 'name'>,
  ) {
    super(message);
    this.name = 'LifecycleError';
  }
}

interface Context {
  job: ClaimedJob;
  graphId: string;
  version: number;
  lease: JobLease;
  attempt: number;
}

/** The id iam builds for an agent of a flow version. */
function iamAgentId(agent: FlowAgent): string {
  return `${agent.iamName}-v${agent.graphVersion}-0-0`;
}

const versionIs = (graphId: string, version: number) =>
  and(eq(graphVersions.graphId, graphId), eq(graphVersions.version, version));

const agentsOf = (graphId: string, version: number) =>
  and(eq(agents.graphId, graphId), eq(agents.graphVersion, version));

/** The flow version's status and whether its flow is archived. */
async function readVersion(
  db: TenantDb | TenantTx,
  graphId: string,
  version: number,
) {
  const [row] = await db
    .select({ status: graphVersions.status })
    .from(graphVersions)
    .where(versionIs(graphId, version));
  const graph = await db.execute<{ archived: boolean }>(sql`
    SELECT archived_at IS NOT NULL AS archived
    FROM flow_builder_graphs WHERE id = ${graphId}
  `);
  return {
    status: row?.status,
    archived: graph.rows[0]?.archived ?? false,
  };
}

/**
 * Locks the graph row and then the version row (the order home uses for
 * publish, abandon and archive) and reads them.
 */
async function lockVersion(tx: TenantTx, graphId: string, version: number) {
  await tx.execute(sql`
    SELECT 1 FROM flow_builder_graphs WHERE id = ${graphId} FOR NO KEY UPDATE
  `);
  await tx.execute(sql`
    SELECT 1 FROM flow_builder_graph_versions
    WHERE graph_id = ${graphId} AND version = ${version} FOR NO KEY UPDATE
  `);
  return readVersion(tx, graphId, version);
}

async function endJob(
  tx: TenantTx,
  jobId: string,
  status: 'completed' | 'failed',
  error: string | null = null,
) {
  await tx.execute(sql`
    UPDATE flow_jobs SET status = ${status}, error = ${error}, updated_at = clock_timestamp()
    WHERE id = ${jobId}
  `);
}

/**
 * Handles the lifecycle jobs (publish, retire, cleanup) of the agents of a
 * flow version. Runs in the main process: these jobs have no graph definition
 * and never reach a graph worker.
 *
 * Every step can be repeated: a job may be retried, or taken over after a
 * crash, and retire and cleanup may act on the same agents at the same time.
 *
 * `agents.kid` is written before a registration is sent, so an agent with a
 * kid but no agent_id may exist in iam (the answer was lost): cleanup and
 * retire must deal with it.
 */
@Injectable()
export class AgentLifecycleService {
  private readonly logger = new Logger(AgentLifecycleService.name);

  constructor(
    private readonly tenantDbFactory: TenantDbFactory,
    private readonly tenantRegistry: TenantRegistryService,
    private readonly iam: IamRegistrarClient,
    private readonly config: LifecycleConfig,
    private readonly options: { heartbeatMs?: number } = {},
  ) {}

  /**
   * Handles one claimed job to the point where it is completed, failed or
   * queued again. Never rejects: if even that cannot be written, the job stays
   * `running` and is claimed again after its lease, which counts an attempt.
   */
  async process(job: ClaimedJob): Promise<void> {
    const label = `id=${job.id} type=${job.type} schema=${job.schemaName}`;
    let lease: JobLease | undefined;
    try {
      lease = new JobLease(this.tenantDbFactory, job.schemaName, job.id);
      const acquired = await lease.acquire();
      if (!acquired) {
        this.logger.warn(`lifecycle job is no longer running: ${label}`);
        return;
      }
      lease.startHeartbeat(this.options.heartbeatMs ?? HEARTBEAT_MS);
      await this.attempt(job, lease, acquired);
    } catch (err) {
      if (err instanceof LeaseLostError) {
        this.logger.warn(`lifecycle job taken over elsewhere: ${label}`);
        return;
      }
      this.logError(`lifecycle job left to its lease: ${label}`, err);
    } finally {
      lease?.stopHeartbeat();
    }
  }

  private async attempt(
    job: ClaimedJob,
    lease: JobLease,
    acquired: { attempt: number; previousError: string | null },
  ): Promise<void> {
    const input = job.input as Partial<LifecycleJobInput> | null;
    const { graphId, version } = input ?? {};
    if (typeof graphId !== 'string' || typeof version !== 'number') {
      this.logger.error(`job ${job.id} has no graphId and version`);
      await lease.write((tx) =>
        endJob(tx, job.id, 'failed', 'invalid job input'),
      );
      return;
    }
    const ctx: Context = {
      job,
      graphId,
      version,
      lease,
      attempt: acquired.attempt,
    };

    try {
      const maxAttempts = this.maxAttempts(job.type);
      if (ctx.attempt > maxAttempts) {
        throw new LifecycleError(
          `gave up after ${maxAttempts} attempts${acquired.previousError ? `: ${acquired.previousError}` : ''}`,
          true,
        );
      }
      if (job.type === 'publish') await this.publish(ctx);
      else if (job.type === 'cleanup') await this.cleanup(ctx);
      else if (job.type === 'retire') await this.retire(ctx);
      else throw new LifecycleError(`unknown job type '${job.type}'`, true);
    } catch (err) {
      if (err instanceof LeaseLostError) throw err;
      await this.handleFailure(ctx, err);
    }
  }

  private async publish(ctx: Context): Promise<void> {
    const { graphId, version } = ctx;
    const state = await readVersion(this.db(ctx), graphId, version);
    if (state.status === 'published' || state.status === 'deprecated') {
      return this.finish(ctx, 'completed');
    }
    if (state.status !== 'publishing') {
      return this.finish(
        ctx,
        'failed',
        `nothing to publish: the version is ${state.status ?? 'gone'}`,
      );
    }

    const pending = (await this.listAgents(ctx)).filter(
      (agent) => agent.status !== 'registered',
    );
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

  private async assertStillPublishing(ctx: Context): Promise<void> {
    const state = await readVersion(this.db(ctx), ctx.graphId, ctx.version);
    if (state.archived) {
      throw new LifecycleError('the flow was archived while publishing', true);
    }
    if (state.status !== 'publishing') {
      throw new LifecycleError('the version is no longer publishing', true);
    }
  }

  private async register(
    ctx: Context,
    token: string,
    tenantSlug: string,
    agent: FlowAgent,
  ): Promise<void> {
    if (agent.status === 'retiring' || agent.status === 'retired') {
      throw new LifecycleError('the agent was retired', true, agent);
    }
    const { publicJwk } = deriveAgentKey({
      master: this.config.agentKeyMasterSecret,
      tenantSlug,
      iamName: agent.iamName,
      graphVersion: agent.graphVersion,
      keyVersion: agent.keyVersion,
    });
    const kid = keyId(publicJwk);

    // Recorded first: if the answer is lost, cleanup and retire still find it.
    await ctx.lease.write(async (tx) => {
      const marked = await tx
        .update(agents)
        .set({ kid, publicJwk })
        .where(
          and(
            eq(agents.id, agent.id),
            inArray(agents.status, ['pending', 'failed']),
          ),
        )
        .returning({ id: agents.id });
      if (marked.length === 0) {
        throw new LifecycleError('the agent changed meanwhile', false, agent);
      }
    });

    let registered: Omit<RegisteredAgent, 'created'>;
    try {
      registered = await this.registerInIam(ctx, token, agent, publicJwk, kid);
    } catch (err) {
      if (!(err instanceof IamCallError)) throw err;
      throw new LifecycleError(err.message, !err.transient, agent);
    }

    // Stored whatever happened to the row meanwhile: iam holds this agent.
    await ctx.lease.write(async (tx) => {
      await tx
        .update(agents)
        .set({
          agentId: registered.agentId,
          subject: registered.subject,
          kid,
          publicJwk,
          status: 'registered',
          registeredAt: sql`now()`,
          retiredAt: null,
          error: null,
        })
        .where(eq(agents.id, agent.id));
    });
    this.logger.log(
      `agent registered: schema=${ctx.job.schemaName} agentId=${registered.agentId} kid=${kid}`,
    );
  }

  private async registerInIam(
    ctx: Context,
    token: string,
    agent: FlowAgent,
    publicKey: AgentKey['publicJwk'],
    kid: string,
  ): Promise<Omit<RegisteredAgent, 'created'>> {
    const refused = (reason: string) => new LifecycleError(reason, true, agent);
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
    } catch (err) {
      if (!(err instanceof IamCallError)) throw err;
      if (err.status !== 409) {
        await this.forgetRefusedKey(ctx, agent, err);
        throw err;
      }
    }

    // Already registered: ours if the key matches (e.g. the profile changed).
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

  /**
   * Clears the key recorded before a registration that certainly created
   * nothing: iam refused it, or it was never sent. Kept if an earlier attempt
   * had recorded one. Not for a 409, nor for the calls that follow one: an
   * agent exists then.
   */
  private async forgetRefusedKey(
    ctx: Context,
    agent: FlowAgent,
    err: IamCallError,
  ): Promise<void> {
    const refused =
      !err.transient &&
      (err.status === null || (err.status >= 400 && err.status < 500));
    if (!refused || agent.kid !== null) return;
    await ctx.lease.write(async (tx) => {
      await tx
        .update(agents)
        .set({ kid: null, publicJwk: null })
        .where(eq(agents.id, agent.id));
    });
  }

  private async finalizePublish(ctx: Context): Promise<void> {
    const { graphId, version, job } = ctx;
    const outcome = await ctx.lease.write(async (tx) => {
      const state = await lockVersion(tx, graphId, version);
      if (state.archived) {
        throw new LifecycleError(
          'the flow was archived while publishing',
          true,
        );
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

      // First, as only one version of a flow may be published.
      const [previous] = await tx
        .update(graphVersions)
        .set({
          status: 'deprecated',
          deprecatedAt: sql`now()`,
          updatedAt: sql`now()`,
        })
        .where(
          and(
            eq(graphVersions.graphId, graphId),
            eq(graphVersions.status, 'published'),
          ),
        )
        .returning({ version: graphVersions.version });
      await tx
        .update(graphVersions)
        .set({
          status: 'published',
          publishError: null,
          publishedAt: sql`now()`,
          // NULL rather than a foreign key failure if the user is gone.
          publishedBy: sql`COALESCE(${graphVersions.publishedBy}, (SELECT id FROM users WHERE id = ${job.userId}))`,
          updatedAt: sql`now()`,
        })
        .where(versionIs(graphId, version));
      await endJob(tx, job.id, 'completed');
      const retiring = previous
        ? await enqueueRetireIfIdle(tx, graphId, previous.version, job.userId)
        : false;
      return { previous: previous?.version, retiring };
    });
    this.logger.log(
      `version published: schema=${job.schemaName} graphId=${graphId} version=${version} deprecated=${outcome.previous ?? 'none'} retireQueued=${outcome.retiring}`,
    );
  }

  private async cleanup(ctx: Context): Promise<void> {
    const { graphId, version } = ctx;
    const { status } = await readVersion(this.db(ctx), graphId, version);
    if (status === undefined || status === 'draft') {
      return this.finish(ctx, 'completed');
    }
    if (status !== 'publish_failed') {
      return this.finish(
        ctx,
        'failed',
        `nothing cleaned up: the version is ${status}`,
      );
    }

    // Agents never sent to iam have no key recorded and need no call.
    const inIam = (await this.listAgents(ctx)).filter(
      (agent) => agent.agentId !== null || agent.kid !== null,
    );
    await this.forEachAgent(ctx, inIam, async (token, agent) => {
      // Before the call: if the delete takes effect but its answer is lost,
      // a retried publish must not skip the agent. agent_id and kid stay, so
      // that it can still be removed or revoked.
      await ctx.lease.write(async (tx) => {
        await tx
          .update(agents)
          .set({ status: 'pending' })
          .where(and(eq(agents.id, agent.id), eq(agents.status, 'registered')));
      });
      await this.removeFromIam(ctx, token, agent);
      // At once, so that a later failure leaves no claim that it exists.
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
          .where(eq(agents.id, agent.id));
      });
    });

    await ctx.lease.write(async (tx) => {
      const state = await lockVersion(tx, graphId, version);
      if (state.status !== 'publish_failed') {
        throw new LifecycleError(
          'the version changed while cleaning up',
          false,
        );
      }
      const recorded = await tx
        .select({ id: agents.id })
        .from(agents)
        .where(
          and(
            agentsOf(graphId, version),
            or(isNotNull(agents.agentId), isNotNull(agents.kid)),
          ),
        );
      if (recorded.length > 0) {
        throw new LifecycleError('the agents changed while cleaning up', false);
      }
      await tx.delete(agents).where(agentsOf(graphId, version));
      await tx
        .update(graphVersions)
        .set({ status: 'draft', publishError: null, updatedAt: sql`now()` })
        .where(versionIs(graphId, version));
      await endJob(tx, ctx.job.id, 'completed');
    });
    this.logger.log(
      `publish abandoned: schema=${ctx.job.schemaName} graphId=${graphId} version=${version} removed=${inIam.length}`,
    );
  }

  private async removeFromIam(
    ctx: Context,
    token: string,
    agent: FlowAgent,
  ): Promise<void> {
    await ctx.lease.renew();
    if (agent.agentId !== null) {
      await this.iam.removeAgent(token, agent.agentId);
      return;
    }
    // The registration answer was never seen. Revoking our key shows whether
    // iam holds an agent of ours; one with only another key is not deleted.
    const agentId = iamAgentId(agent);
    const revoked = await this.iam.revokeKey(
      token,
      agentId,
      agent.kid!,
      ABANDON_REASON,
    );
    if (revoked === 'already') return;
    await ctx.lease.renew();
    await this.iam.removeAgent(token, agentId);
  }

  private async retire(ctx: Context): Promise<void> {
    const { graphId, version } = ctx;
    const state = await readVersion(this.db(ctx), graphId, version);
    if (state.status === undefined) return this.finish(ctx, 'completed');
    // Only a superseded version, or any version of an archived flow.
    if (state.status !== 'deprecated' && !state.archived) {
      return this.finish(
        ctx,
        'failed',
        `nothing retired: the version is ${state.status} and the flow is not archived`,
      );
    }

    await ctx.lease.write(async (tx) => {
      await tx
        .update(agents)
        .set({ status: 'retiring' })
        .where(and(agentsOf(graphId, version), ne(agents.status, 'retired')));
    });
    const retiring = (await this.listAgents(ctx)).filter(
      (agent) => agent.status !== 'retired',
    );
    const withoutKey = retiring.filter((agent) => agent.kid === null);
    for (const agent of withoutKey) await this.markRetired(ctx, agent);

    const withKey = retiring.filter((agent) => agent.kid !== null);
    await this.forEachAgent(ctx, withKey, async (token, agent) => {
      await ctx.lease.renew();
      await this.iam.revokeKey(
        token,
        agent.agentId ?? iamAgentId(agent),
        agent.kid!,
        RETIRE_REASON,
      );
      await this.markRetired(ctx, agent);
    });

    await ctx.lease.write(async (tx) => {
      const left = await tx
        .select({ id: agents.id })
        .from(agents)
        .where(and(agentsOf(graphId, version), ne(agents.status, 'retired')));
      if (left.length > 0) {
        throw new LifecycleError('the agents changed while retiring', false);
      }
      await endJob(tx, ctx.job.id, 'completed');
    });
    this.logger.log(
      `agents retired: schema=${ctx.job.schemaName} graphId=${graphId} version=${version} count=${retiring.length}`,
    );
  }

  /**
   * Only if the row still names what was revoked, or nothing (a concurrent
   * cleanup removed it): a registration stored meanwhile still needs revoking.
   */
  private async markRetired(ctx: Context, agent: FlowAgent): Promise<void> {
    await ctx.lease.write(async (tx) => {
      await tx
        .update(agents)
        .set({ status: 'retired', retiredAt: sql`now()`, error: null })
        .where(
          and(
            eq(agents.id, agent.id),
            or(
              and(isNull(agents.agentId), isNull(agents.kid)),
              and(
                sql`${agents.agentId} IS NOT DISTINCT FROM ${agent.agentId}`,
                sql`${agents.kid} IS NOT DISTINCT FROM ${agent.kid}`,
              ),
            ),
          ),
        );
    });
  }

  /**
   * Applies `act` to every agent even when some fail, recording each failure
   * on its row, then throws one retryable error naming them.
   */
  private async forEachAgent(
    ctx: Context,
    list: FlowAgent[],
    act: (token: string, agent: FlowAgent) => Promise<void>,
  ): Promise<void> {
    if (list.length === 0) return;
    const token = await this.registrarToken(ctx);
    const failures: string[] = [];
    for (const agent of list) {
      try {
        await act(token, agent);
      } catch (err) {
        if (!(err instanceof IamCallError)) throw err;
        failures.push(`agent "${agent.name}": ${err.message}`);
        await ctx.lease.write(async (tx) => {
          await tx
            .update(agents)
            .set({ error: err.message })
            .where(eq(agents.id, agent.id));
        });
      }
    }
    if (failures.length > 0) {
      throw new LifecycleError(failures.join('; '), false);
    }
  }

  /** A retire job keeps trying far longer: until it succeeds, keys stay live. */
  private maxAttempts(type: string): number {
    return type === 'retire'
      ? this.config.lifecycleRetireMaxAttempts
      : this.config.lifecycleMaxAttempts;
  }

  /**
   * Queues the job again, or ends it. A publish also ends on a failure that
   * cannot be repaired by waiting; retire and cleanup use every attempt.
   */
  private async handleFailure(ctx: Context, err: unknown): Promise<void> {
    const { job, graphId, version, attempt } = ctx;
    const known = err instanceof LifecycleError ? err : undefined;
    // Other errors (e.g. database) may quote SQL: logged, not stored.
    const reason = known
      ? known.message
      : 'internal engine error (see the engine log)';
    const message = known?.agent
      ? `agent "${known.agent.name}": ${reason}`
      : reason;
    if (!known) this.logError(`lifecycle job ${job.id} failed`, err);

    const maxAttempts = this.maxAttempts(job.type);
    const terminal =
      attempt >= maxAttempts ||
      (job.type === 'publish' && (known?.permanent ?? false));
    const delay = retryDelaySeconds(attempt);

    await ctx.lease.write(async (tx) => {
      const state =
        terminal && job.type !== 'retire'
          ? await lockVersion(tx, graphId, version)
          : undefined;
      if (known?.agent) {
        await tx
          .update(agents)
          .set({ error: reason, ...(terminal ? { status: 'failed' } : {}) })
          .where(
            and(
              eq(agents.id, known.agent.id),
              inArray(agents.status, ['pending', 'failed']),
            ),
          );
      }
      if (!terminal) {
        await tx.execute(sql`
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
            updatedAt: sql`now()`,
          })
          .where(
            and(
              versionIs(graphId, version),
              eq(graphVersions.status, 'publishing'),
            ),
          );
        // Archiving may have retired the agents before they were registered.
        if (state?.archived) await this.queueRetire(tx, ctx);
      } else if (job.type === 'cleanup') {
        await tx
          .update(graphVersions)
          .set({
            publishError: `abandoning the publish failed: ${message}`,
            updatedAt: sql`now()`,
          })
          .where(
            and(
              versionIs(graphId, version),
              eq(graphVersions.status, 'publish_failed'),
            ),
          );
      }
      await endJob(tx, job.id, 'failed', message);
    });

    const line = `lifecycle job ${terminal ? 'failed' : `will retry in ${delay}s`}: id=${job.id} type=${job.type} schema=${job.schemaName} graphId=${graphId} version=${version} attempt=${attempt}/${maxAttempts}: ${message}`;
    if (terminal) this.logger.error(line);
    else this.logger.warn(line);
  }

  /** A retire job for this version, unless one is still waiting to start. */
  private async queueRetire(tx: TenantTx, ctx: Context): Promise<void> {
    const { graphId, version, job } = ctx;
    const input = JSON.stringify({ graphId, version });
    await tx.execute(sql`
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

  private finish(
    ctx: Context,
    status: 'completed' | 'failed',
    error?: string,
  ): Promise<void> {
    const line = `lifecycle job ${status} with nothing to do: id=${ctx.job.id} type=${ctx.job.type} schema=${ctx.job.schemaName} graphId=${ctx.graphId} version=${ctx.version}`;
    if (error) this.logger.warn(`${line}: ${error}`);
    else this.logger.log(line);
    return ctx.lease.write((tx) => endJob(tx, ctx.job.id, status, error));
  }

  private db(ctx: Context): TenantDb {
    return this.tenantDbFactory.getTenantDb(ctx.job.schemaName) as TenantDb;
  }

  private listAgents(ctx: Context): Promise<FlowAgent[]> {
    return this.db(ctx)
      .select()
      .from(agents)
      .where(agentsOf(ctx.graphId, ctx.version))
      .orderBy(asc(agents.name));
  }

  private async tenantSlug(schemaName: string): Promise<string> {
    const slug = await this.tenantRegistry.findSlug(schemaName);
    if (!slug) {
      throw new LifecycleError('the tenant is not registered', true);
    }
    return slug;
  }

  private async registrarToken(ctx: Context): Promise<string> {
    const [row] = await this.db(ctx)
      .select({ value: tenantConfig.value })
      .from(tenantConfig)
      .where(eq(tenantConfig.key, REGISTRAR_TOKEN_KEY));
    const stored = row?.value.token;
    if (typeof stored !== 'string' || !stored) {
      throw new LifecycleError('no registrar token', true);
    }
    try {
      return decryptTenantSecret(stored, this.config.tenantSecretKey);
    } catch {
      throw new LifecycleError('the registrar token cannot be decrypted', true);
    }
  }

  private logError(context: string, err: unknown): void {
    this.logger.error(
      `${context}: ${err instanceof Error ? err.message : String(err)}${describeCause(err)}`,
      err instanceof Error ? err.stack : undefined,
    );
  }
}
