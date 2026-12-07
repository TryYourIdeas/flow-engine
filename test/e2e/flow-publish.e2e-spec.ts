// The services answer untyped JSON, which these tests assert on as it is.
/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-return, @typescript-eslint/no-unsafe-argument */
/**
 * Flow publishing end to end: real Postgres, real `iam`, real `home`, real
 * flow-engine (spec section 14). See README.md. The scenarios build on each
 * other and run in order.
 */
import { createHash, randomUUID, sign } from 'node:crypto';
import type { Client } from 'pg';
import { deriveAgentKey } from '../../src/crypto/agent-keys';
import { request, until, type Reply } from './support/harness';
import {
  HOME_RESOURCE,
  LEGACY_FLOW,
  LEGACY_OWNER_EMAIL,
  LEGACY_TENANT,
  OWNER_EMAIL,
  TENANT,
  startStack,
  type Stack,
} from './support/stack';

const MEMBER_EMAIL = 'member@acme.example.test';
const BILLING_RESOURCE = `${HOME_RESOURCE}/billing`;

const READ = 'e2e:invoices-read';
const APPROVE = 'e2e:invoices-approve';
const PING = 'e2e:global-ping';
const EXPORT = 'e2e:billing-export';

interface AgentRow {
  name: string;
  iamName: string;
  agentId: string | null;
  subject: string | null;
  status: string;
  error: string | null;
}

/** A signed-in tenant user of `home`. */
class Session {
  private constructor(
    private readonly stack: Stack,
    private readonly tenant: string,
    private readonly cookie: string,
  ) {}

  static async login(stack: Stack, tenant: string, email: string) {
    const reply = await request(
      stack.ports.home,
      'POST',
      '/api/auth/iam/test-login',
      { host: `${tenant}.localhost`, body: { email } },
    );
    expect(reply.status).toBe(200);
    const cookie = (reply.headers['set-cookie'] ?? [])
      .map((value) => value.split(';')[0])
      .join('; ');
    expect(cookie).not.toBe('');
    return new Session(stack, tenant, cookie);
  }

  call(method: string, path: string, body?: unknown): Promise<Reply> {
    return request(this.stack.ports.home, method, path, {
      host: `${this.tenant}.localhost`,
      headers: { cookie: this.cookie },
      body,
    });
  }

  /** A call that must succeed. */
  async ok(method: string, path: string, body?: unknown): Promise<any> {
    const reply = await this.call(method, path, body);
    if (reply.status >= 300) {
      throw new Error(
        `${method} ${path}: ${reply.status} ${JSON.stringify(reply.body)}`,
      );
    }
    return reply.body;
  }

  flow(id: string): Promise<any> {
    return this.ok('GET', `/api/flow-builder/graphs/${id}`);
  }

  async agents(id: string, version: number): Promise<AgentRow[]> {
    const body = await this.ok(
      'GET',
      `/api/flow-builder/graphs/${id}/versions/${version}/agents`,
    );
    return body.agents;
  }

  async waitForStatus(
    id: string,
    status: string,
    version: number,
    timeoutMs = 90_000,
  ) {
    return until(
      `version ${version} of flow ${id} to be ${status}`,
      async () => {
        const flow = await this.flow(id);
        const found = flow.versions.find((v: any) => v.version === version);
        return found?.status === status ? found : undefined;
      },
      timeoutMs,
    );
  }
}

const node = (id: string, type: string, data: object) => ({
  id,
  type,
  position: { x: 0, y: 0 },
  data,
});
const llm = (id: string, systemPrompt: string) =>
  node(id, 'llm', {
    systemPrompt,
    provider: 'anthropic',
    model: 'fake',
    temperature: 0,
  });
const agent = (id: string, name: string, profileId: string) =>
  node(id, 'agent', {
    name,
    description: `The ${name} agent`,
    profileId,
    promptName: null,
    promptVersion: null,
  });
/** The nodes in a line, in the order given. */
const chain = (...nodes: ReturnType<typeof node>[]) => ({
  version: 1,
  nodes,
  edges: nodes.slice(1).map((target, i) => ({
    id: `e${i}`,
    source: nodes[i].id,
    target: target.id,
  })),
  viewport: { x: 0, y: 0, zoom: 1 },
});

const form = node('form-1', 'form', {
  label: 'Approval',
  prompt: 'Approve?',
  assigneeMode: 'launcher',
  fields: [{ key: 'note', label: 'Note', type: 'string', required: true }],
});

const b64url = (value: unknown) =>
  Buffer.from(JSON.stringify(value)).toString('base64url');

describe('flow publishing, end to end', () => {
  let stack: Stack;
  let owner: Session;
  let tenantDb: Client;
  let iamDb: Client;
  let homeAppId: string;
  let billingAppId: string;
  let approverProfile: string;
  let readerProfile: string;
  // The flow the version scenarios share.
  let flowId: string;
  let flowKey: string;
  let v1Agents: AgentRow[];

  beforeAll(async () => {
    stack = await startStack();
    tenantDb = await stack.db.connect('home', `tenant_${TENANT}`);
    iamDb = await stack.db.connect('iam');
    owner = await Session.login(stack, TENANT, OWNER_EMAIL);
    await seedAccess();
  }, 900_000);

  afterAll(async () => {
    await tenantDb?.end().catch(() => {});
    await iamDb?.end().catch(() => {});
    if (!stack) return;
    await stack.stop();
    console.log(
      `service logs: ${stack.workspace.dir}\nrefused outbound connections: ${stack.workspace.blockedConnections().join(', ') || 'none'}`,
    );
  }, 120_000);

  /** Two applications, four permissions and two non-admin profiles. */
  async function seedAccess() {
    // The first gated call seeds the tenant and its `home` application.
    const applications = async () =>
      (await owner.ok('GET', '/api/ai-os/applications')).applications as {
        appId: string;
        name: string;
      }[];
    homeAppId = (await applications()).find((a) => a.name === 'home')!.appId;

    const registered = await request(
      stack.ports.iam,
      'POST',
      `/api/clients/${stack.iamClient.id}/apps`,
      {
        headers: { authorization: `Bearer ${stack.iamClient.secret}` },
        body: {
          application: 'billing',
          appName: 'Acme billing',
          tenantId: TENANT,
          authenticatedUrl: `${BILLING_RESOURCE}/authenticated`,
          notAuthenticatedUrl: `${BILLING_RESOURCE}/not-authenticated`,
          resourceUri: BILLING_RESOURCE,
        },
      },
    );
    expect(registered.status).toBe(200);
    billingAppId = registered.body.appId;
    await owner.ok('POST', '/api/ai-os/applications', {
      appId: billingAppId,
      name: 'billing',
    });

    const permission = async (key: string, appId: string | null) =>
      (await owner.ok('POST', '/api/ai-os/permissions', { key, appId }))
        .permission.id as string;
    const read = await permission(READ, homeAppId);
    const approve = await permission(APPROVE, homeAppId);
    const ping = await permission(PING, null);
    const exportBilling = await permission(EXPORT, billingAppId);

    const profile = async (name: string, permissionIds: string[]) => {
      const { role } = await owner.ok('POST', '/api/ai-os/roles', { name });
      await owner.ok('PUT', `/api/ai-os/roles/${role.id}/permissions`, {
        permissionIds,
      });
      const created = await owner.ok('POST', '/api/ai-os/profiles', { name });
      await owner.ok('PUT', `/api/ai-os/profiles/${created.profile.id}/roles`, {
        roleIds: [role.id],
      });
      return created.profile.id as string;
    };
    approverProfile = await profile('e2e-approver', [
      read,
      approve,
      ping,
      exportBilling,
    ]);
    readerProfile = await profile('e2e-reader', [read]);
  }

  async function createFlow(name: string, definition: object) {
    const created = await owner.ok('POST', '/api/flow-builder/graphs', {
      name,
    });
    await owner.ok('PUT', `/api/flow-builder/graphs/${created.id}`, {
      definition,
    });
    return created as { id: string; flowKey: string };
  }

  async function publish(id: string) {
    const reply = await owner.call(
      'POST',
      `/api/flow-builder/graphs/${id}/publish`,
    );
    expect(reply.body).toMatchObject({ status: 'publishing' });
    expect(reply.status).toBe(202);
    return reply.body as { version: number; jobId: string };
  }

  /**
   * Logs an agent in to iam as the broker will: the key is derived from the
   * master secret and signs a client assertion.
   */
  async function agentLogin(
    row: AgentRow,
    version: number,
    resource: string,
  ): Promise<Reply> {
    const { privateKey, publicJwk } = deriveAgentKey({
      master: stack.masterSecret,
      tenantSlug: TENANT,
      iamName: row.iamName,
      graphVersion: version,
      keyVersion: 1,
    });
    const kid = createHash('sha256')
      .update(JSON.stringify({ crv: 'Ed25519', kty: 'OKP', x: publicJwk.x }))
      .digest('base64url');
    const now = Math.floor(Date.now() / 1000);
    const input = `${b64url({ alg: 'EdDSA', typ: 'client-authentication+jwt', kid })}.${b64url(
      {
        iss: row.subject,
        sub: row.subject,
        aud: stack.issuer,
        iat: now,
        exp: now + 50,
        jti: randomUUID(),
      },
    )}`;
    const assertion = `${input}.${sign(null, Buffer.from(input), privateKey).toString('base64url')}`;
    return request(stack.ports.iam, 'POST', '/token', {
      body: {
        grant_type: 'client_credentials',
        client_assertion_type:
          'urn:ietf:params:oauth:client-assertion-type:jwt-bearer',
        client_assertion: assertion,
        resource,
      },
    });
  }

  /** The permission keys iam put in the token, which must be issued. */
  async function scopes(row: AgentRow, version: number, resource: string) {
    const reply = await agentLogin(row, version, resource);
    expect(reply.body).toMatchObject({ token_type: 'Bearer' });
    expect(reply.status).toBe(200);
    const claims = JSON.parse(
      Buffer.from(
        reply.body.access_token.split('.')[1],
        'base64url',
      ).toString(),
    );
    expect(claims).toMatchObject({
      sub: row.subject,
      aud: resource,
      scope: reply.body.scope,
    });
    return (reply.body.scope as string).split(' ').sort();
  }

  const byName = (rows: AgentRow[], name: string) =>
    rows.find((row) => row.name === name)!;

  async function iamAgents(subjects: (string | null)[]) {
    const found = await iamDb.query<{ subject: string; status: string }>(
      'SELECT subject, status FROM agents WHERE subject = ANY($1) ORDER BY subject',
      [subjects],
    );
    return found.rows;
  }

  it('runs an existing flow after the migration', async () => {
    const legacy = await Session.login(
      stack,
      LEGACY_TENANT,
      LEGACY_OWNER_EMAIL,
    );
    const list = await legacy.ok('GET', '/api/flow-builder/graphs');
    const found = list.find((g: any) => g.name === LEGACY_FLOW);
    expect(found).toBeDefined();
    const flow = await legacy.flow(found.id);
    expect(flow).toMatchObject({ version: 1, status: 'published' });
    expect(flow.flowKey).toMatch(/^f[a-z0-9]{5}$/);

    const started = await legacy.ok(
      'POST',
      `/api/flow-builder/graphs/${found.id}/run`,
      { input: 'hello' },
    );
    await until('the legacy flow run to complete', async () => {
      const state = await legacy.ok(
        'GET',
        `/api/flow-builder/runs/${started.runId}`,
      );
      if (state.status === 'failed') throw new Error(state.error);
      return state.status === 'completed';
    });
  }, 120_000);

  it('publishes v1 of a flow with two agents and registers both in iam', async () => {
    const created = await createFlow(
      'Invoices',
      chain(
        form,
        llm('llm-1', 'v1'),
        agent('agent-a', 'approver', approverProfile),
        agent('agent-b', 'reader', readerProfile),
      ),
    );
    flowId = created.id;
    flowKey = created.flowKey;

    expect((await publish(flowId)).version).toBe(1);
    await owner.waitForStatus(flowId, 'published', 1);

    v1Agents = await owner.agents(flowId, 1);
    expect(v1Agents).toHaveLength(2);
    for (const row of v1Agents) {
      expect(row).toMatchObject({
        status: 'registered',
        iamName: `${flowKey}-${row.name}`,
        agentId: `${flowKey}-${row.name}-v1-0-0`,
        subject: `agent:${TENANT}:${flowKey}-${row.name}-v1-0-0`,
        error: null,
      });
    }
    expect(await iamAgents(v1Agents.map((a) => a.subject))).toEqual(
      v1Agents.map((a) => ({ subject: a.subject, status: 'active' })),
    );
  }, 150_000);

  it('gives an agent exactly the permission keys of its profile for the application', async () => {
    const approver = byName(v1Agents, 'approver');
    const reader = byName(v1Agents, 'reader');

    expect(await scopes(approver, 1, HOME_RESOURCE)).toEqual(
      [APPROVE, PING, READ].sort(),
    );
    expect(await scopes(approver, 1, BILLING_RESOURCE)).toEqual(
      [EXPORT, PING].sort(),
    );
    expect(await scopes(reader, 1, HOME_RESOURCE)).toEqual([READ]);

    // Its profile grants nothing of billing: not registered for it.
    const refused = await agentLogin(reader, 1, BILLING_RESOURCE);
    expect(refused.body.error).toBe('invalid_target');
    expect(refused.status).toBe(400);
  }, 120_000);

  it('turns an edit of the published flow into a v2 draft', async () => {
    const saved = await owner.ok('PUT', `/api/flow-builder/graphs/${flowId}`, {
      definition: chain(
        form,
        llm('llm-1', 'v2'),
        agent('agent-a', 'approver', approverProfile),
        agent('agent-b', 'reader', readerProfile),
      ),
    });
    expect(saved).toMatchObject({ version: 2, status: 'draft' });
    const flow = await owner.flow(flowId);
    expect(flow.versions.map((v: any) => [v.version, v.status])).toEqual([
      [2, 'draft'],
      [1, 'published'],
    ]);
  }, 60_000);

  it('refuses a publisher who lacks a permission of an agent profile', async () => {
    const created = await createFlow(
      'Not yours to publish',
      chain(llm('llm-1', 'x'), agent('agent-a', 'approver', approverProfile)),
    );
    await owner.ok('POST', '/api/ai-os/team', {
      email: MEMBER_EMAIL,
      name: 'Member',
    });
    const member = await Session.login(stack, TENANT, MEMBER_EMAIL);

    const reply = await member.call(
      'POST',
      `/api/flow-builder/graphs/${created.id}/publish`,
    );

    expect(reply.status).toBe(403);
    // Refused for the profile's permissions, not for the route itself.
    expect(reply.body.data.profile).toBe('e2e-approver');
    expect([...reply.body.data.missing].sort()).toEqual(
      [APPROVE, EXPORT, PING, READ].sort(),
    );
    expect(await owner.flow(created.id)).toMatchObject({
      version: 1,
      status: 'draft',
    });
    expect(await owner.agents(created.id, 1)).toEqual([]);
    const jobs = await tenantDb.query(
      'SELECT 1 FROM flow_jobs WHERE graph_id = $1',
      [created.id],
    );
    expect(jobs.rowCount).toBe(0);
  }, 90_000);

  it('keeps a paused v1 run resumable after v2 is published, then retires v1', async () => {
    // home refuses to start a version with Agent nodes in this phase, so the
    // run of v1 is queued directly, as home's run route would queue it if it
    // did not: the engine definition without the agent nodes.
    const refused = await owner.call(
      'POST',
      `/api/flow-builder/graphs/${flowId}/run`,
      { input: 'hi' },
    );
    expect(refused.status).toBe(422);
    const user = await tenantDb.query<{ id: string }>(
      'SELECT id FROM users WHERE email = $1',
      [OWNER_EMAIL],
    );
    const definition = {
      entryNodeId: 'form-1',
      nodes: [form, llm('llm-1', 'v1')].map(({ id, type, data }) => ({
        id,
        type,
        data,
      })),
      edges: [{ source: 'form-1', target: 'llm-1' }],
      stateSchema: { fields: [{ key: 'note', type: 'string' }] },
    };
    const queued = await tenantDb.query<{ id: string }>(
      `INSERT INTO flow_jobs (type, graph_id, graph_version, user_id, input)
       VALUES ('run', $1, 1, $2, $3) RETURNING id`,
      [
        flowId,
        user.rows[0].id,
        JSON.stringify({ definition, input: { input: 'hi' } }),
      ],
    );
    const runId = queued.rows[0].id;
    const jobStatus = async () =>
      (await owner.ok('GET', `/api/flow-builder/runs/${runId}`))
        .status as string;
    await until('the run to pause', async () => {
      const status = await jobStatus();
      if (status === 'failed') throw new Error('the run failed');
      return status === 'waiting';
    });
    const task = await tenantDb.query<{ id: string }>(
      'SELECT id FROM inbox_tasks WHERE run_id = $1',
      [runId],
    );
    expect(task.rowCount).toBe(1);

    expect((await publish(flowId)).version).toBe(2);
    await owner.waitForStatus(flowId, 'published', 2);

    const paused = (await owner.flow(flowId)).versions.find(
      (v: any) => v.version === 1,
    );
    expect(paused).toMatchObject({ status: 'deprecated', runsInProgress: 1 });
    expect((await owner.agents(flowId, 1)).map((a) => a.status)).toEqual([
      'registered',
      'registered',
    ]);
    const retireJobs = () =>
      tenantDb.query<{ status: string }>(
        `SELECT status FROM flow_jobs
         WHERE graph_id = $1 AND graph_version = 1 AND type = 'retire'`,
        [flowId],
      );
    expect((await retireJobs()).rows).toEqual([]);
    expect(await jobStatus()).toBe('waiting');
    // Positive control for the refusal below.
    expect(await scopes(byName(v1Agents, 'reader'), 1, HOME_RESOURCE)).toEqual([
      READ,
    ]);

    await owner.ok('POST', `/api/inbox/${task.rows[0].id}/submit`, {
      values: { note: 'approved' },
    });

    await until('the v1 agents to be retired', async () =>
      (await owner.agents(flowId, 1)).every((a) => a.status === 'retired'),
    );
    const runRows = await tenantDb.query(
      `SELECT type, status, graph_version FROM flow_jobs
       WHERE id = $1 OR run_id = $1 ORDER BY created_at`,
      [runId],
    );
    expect(runRows.rows).toEqual([
      { type: 'run', status: 'completed', graph_version: 1 },
      { type: 'resume', status: 'completed', graph_version: 1 },
    ]);
    await until('the retire job to complete', async () =>
      (await retireJobs()).rows.every((job) => job.status === 'completed'),
    );
    expect((await retireJobs()).rowCount).toBe(1);

    for (const row of v1Agents) {
      const login = await agentLogin(row, 1, HOME_RESOURCE);
      expect(login.body.error).toBe('invalid_client');
      expect(login.status).toBe(401);
      expect(login.body.access_token).toBeUndefined();
      const audit = await iamDb.query(
        `SELECT success, reason FROM agent_audit_events
         WHERE subject = $1 ORDER BY id DESC LIMIT 1`,
        [row.subject],
      );
      expect(audit.rows).toEqual([{ success: false, reason: 'unknown_key' }]);
    }

    const v2Agents = await owner.agents(flowId, 2);
    expect(v2Agents.map((a) => a.status)).toEqual(['registered', 'registered']);
    expect(await scopes(byName(v2Agents, 'reader'), 2, HOME_RESOURCE)).toEqual([
      READ,
    ]);
  }, 240_000);

  it('fails a publish while iam is down and succeeds on Retry', async () => {
    const created = await createFlow(
      'Outage',
      chain(llm('llm-1', 'x'), agent('agent-a', 'reader', readerProfile)),
    );
    await stack.iam.stop();
    await expect(
      request(stack.ports.iam, 'GET', '/.well-known/jwks.json'),
    ).rejects.toThrow();

    const { jobId } = await publish(created.id);

    const job = async () =>
      (
        await tenantDb.query<{
          status: string;
          attempts: number;
          error: string | null;
          wait: number | null;
        }>(
          `SELECT status, attempts, error,
                  extract(epoch FROM run_after - updated_at)::float AS wait
           FROM flow_jobs WHERE id = $1`,
          [jobId],
        )
      ).rows[0];
    const first = await until('the first attempt to fail', async () => {
      const row = await job();
      return row.status === 'pending' && row.attempts === 1 && row.error
        ? row
        : undefined;
    });
    expect(first.wait).toBeGreaterThan(55);
    expect(await owner.flow(created.id)).toMatchObject({
      status: 'publishing',
    });

    // The second and last attempt follows the real 60 s backoff.
    const failed = await owner.waitForStatus(
      created.id,
      'publish_failed',
      1,
      150_000,
    );
    expect(failed.publishError).toContain('agent "reader"');
    expect(await job()).toMatchObject({ status: 'failed', attempts: 2 });
    expect(await owner.agents(created.id, 1)).toMatchObject([
      { name: 'reader', status: 'failed', agentId: null },
    ]);

    stack.iam.start();
    await stack.waitForIam();
    owner = await Session.login(stack, TENANT, OWNER_EMAIL);

    expect((await publish(created.id)).version).toBe(1);
    await owner.waitForStatus(created.id, 'published', 1);
    const [row] = await owner.agents(created.id, 1);
    expect(row).toMatchObject({ status: 'registered', error: null });
    expect((await owner.flow(created.id)).publishError).toBeNull();
    expect(await scopes(row, 1, HOME_RESOURCE)).toEqual([READ]);
  }, 420_000);

  it('sent no email', () => {
    expect(stack.mailCalls()).toBe(0);
  });
});
