import { Logger } from '@nestjs/common';
import { createCipheriv, createHash, randomBytes } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { and, asc, eq, sql } from 'drizzle-orm';
import { AgentLifecycleService } from './agent-lifecycle.service';
import { deriveAgentKey } from '../crypto/agent-keys';
import { IamRegistrarClient } from '../iam/registrar-client';
import { JobClaimService } from '../jobs/job-claim.service';
import { TenantRegistryService } from '../tenants/tenant-registry.service';
import {
  clearTenantSchema,
  clearTenants,
  ensureTenantSchema,
  ensureTenantsTable,
  seedFlowJob,
  seedGraph,
  seedTenant,
  testDb,
  testTenantDbFactory,
} from '../db/test/seed';
import {
  agents,
  flowJobs,
  graphVersions,
  tenantConfig,
  type GraphVersionStatus,
} from '../db/schema/tenant';
import { AgentSigner } from '../agent-runtime/agent-signer';
import type { LifecycleJobType } from '../jobs/job.types';

const TOKEN = 'registrar-token-SECRET-do-not-log';
const MASTER = Buffer.alloc(32, 7);
const SECRET_KEY = Buffer.alloc(32, 9);
const SLUG = 'acme';
const USER = '22222222-2222-2222-2222-222222222222';
const MAX_ATTEMPTS = 3;
const RETIRE_MAX_ATTEMPTS = MAX_ATTEMPTS + 4;

const thumbprint = (x: string) =>
  createHash('sha256')
    .update(JSON.stringify({ crv: 'Ed25519', kty: 'OKP', x }))
    .digest('base64url');

function encrypt(plain: string, key: Buffer): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const data = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  return [iv, cipher.getAuthTag(), data]
    .map((part) => part.toString('base64'))
    .join(':');
}

const derivedKey = (iamName: string, graphVersion = 1) =>
  deriveAgentKey({
    master: MASTER,
    tenantSlug: SLUG,
    iamName,
    graphVersion,
    keyVersion: 1,
  });

interface StubAgent {
  keys: { kid: string; revoked: boolean; reason?: string }[];
  applications: string[];
  /** Held by another client: invisible to us, conflicts on register. */
  foreign?: boolean;
}

interface StubRequest {
  method: string;
  path: string;
  authorization?: string;
  body: Record<string, unknown> | null;
}

type Override = { status: number; body?: unknown } | undefined;

/** Just enough of iam's registrar API, with its status codes and messages. */
class StubIam {
  agents = new Map<string, StubAgent>();
  requests: StubRequest[] = [];
  /** May answer instead of the stub, or act while a request is in flight. */
  hook: (request: StubRequest) => Override | Promise<Override> = () =>
    undefined;
  url = '';
  private server!: Server;

  async start() {
    this.server = createServer((req, res) => {
      let raw = '';
      req.on('data', (chunk) => (raw += chunk));
      req.on('end', () => {
        const request: StubRequest = {
          method: req.method!,
          path: req.url!.replace('/api/clients/home/agents', ''),
          authorization: req.headers.authorization,
          body: raw ? (JSON.parse(raw) as Record<string, unknown>) : null,
        };
        this.requests.push(request);
        void (async () => {
          const answer = (await this.hook(request)) ?? this.answer(request);
          res.writeHead(answer.status, { 'content-type': 'application/json' });
          res.end(answer.body ? JSON.stringify(answer.body) : '');
        })();
      });
    });
    await new Promise<void>((resolve) =>
      this.server.listen(0, '127.0.0.1', resolve),
    );
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  async stop() {
    this.server.closeAllConnections();
    await new Promise((resolve) => this.server.close(resolve));
  }

  reset() {
    this.agents.clear();
    this.requests = [];
    this.hook = () => undefined;
  }

  seed(agentId: string, kid: string, applications: string[] = []) {
    this.agents.set(agentId, {
      keys: [{ kid, revoked: false }],
      applications,
    });
  }

  calls() {
    return this.requests.map((r) => `${r.method} ${r.path}`);
  }

  private body(agentId: string) {
    const agent = this.agents.get(agentId)!;
    return {
      agentId,
      subject: `agent:${SLUG}:${agentId}`,
      kid: agent.keys.filter((k) => !k.revoked).at(-1)?.kid ?? null,
      applications: agent.applications,
    };
  }

  private answer(request: StubRequest): { status: number; body?: unknown } {
    const { method, path, body } = request;
    const missing = (message: string) => ({
      status: 404,
      body: { data: { message } },
    });
    const [, agentId, section, kid] = path.split('/');
    if (method === 'POST' && !agentId) {
      const input = body as {
        name: string;
        version: string;
        publicKey: { x: string };
        applications: string[];
      };
      const id = `${input.name}-v${input.version.replaceAll('.', '-')}`;
      const ours = thumbprint(input.publicKey.x);
      const existing = this.agents.get(id);
      if (!existing) {
        this.seed(id, ours, input.applications);
        return { status: 201, body: this.body(id) };
      }
      const same =
        !existing.foreign &&
        existing.keys.some((k) => k.kid === ours && !k.revoked) &&
        existing.applications.join() === input.applications.join();
      return same
        ? { status: 200, body: this.body(id) }
        : { status: 409, body: { data: { message: 'Conflict.' } } };
    }
    const agent = this.agents.get(agentId);
    if (!agent || agent.foreign) return missing('Agent not found.');
    if (method === 'GET') return { status: 200, body: this.body(agentId) };
    if (method === 'DELETE') {
      this.agents.delete(agentId);
      return { status: 204 };
    }
    if (method === 'PUT' && section === 'applications') {
      agent.applications = (body as { applications: string[] }).applications;
      return { status: 200, body: this.body(agentId) };
    }
    const key = agent.keys.find((k) => k.kid === kid);
    if (!key) return missing('Key not found.');
    key.revoked = true;
    key.reason = (body as { reason: string }).reason;
    return { status: 200, body: this.body(agentId) };
  }
}

describe('AgentLifecycleService against a stub iam', () => {
  const { db: publicDb, pool } = testDb();
  const tenantDbFactory = testTenantDbFactory();
  const registry = new TenantRegistryService(publicDb);
  const claims = new JobClaimService(tenantDbFactory);
  const iam = new StubIam();
  const schemaName = 'tenant_test_lifecycle';
  const logged: string[] = [];
  let service: AgentLifecycleService;
  let graphId: string;

  const db = () => tenantDbFactory.getTenantDb(schemaName);

  function buildService(options?: { heartbeatMs?: number }) {
    const config = {
      agentKeyMasterSecret: MASTER,
      tenantSecretKey: SECRET_KEY,
      lifecycleMaxAttempts: MAX_ATTEMPTS,
      lifecycleRetireMaxAttempts: RETIRE_MAX_ATTEMPTS,
    };
    const client = new IamRegistrarClient({
      iamUrl: iam.url,
      iamClientId: 'home',
      iamHttpTimeoutMs: 2000,
    });
    return new AgentLifecycleService(
      tenantDbFactory,
      registry,
      client,
      new AgentSigner(config.agentKeyMasterSecret),
      config,
      options,
    );
  }

  beforeAll(async () => {
    await ensureTenantsTable();
    await ensureTenantSchema(schemaName);
    await iam.start();
    process.env.NUXT_ADD_DEBUG_LOGS = 'true';
    service = buildService();
  });

  beforeEach(async () => {
    for (const level of ['log', 'warn', 'error', 'debug'] as const) {
      jest
        .spyOn(Logger.prototype, level)
        .mockImplementation((...args: unknown[]) => {
          logged.push(args.map(String).join(' '));
        });
    }
    await clearTenants(publicDb);
    await seedTenant(publicDb, { slug: SLUG, schemaName });
    await db().execute(sql`INSERT INTO users (id) VALUES (${USER})`);
    graphId = await seedGraph(tenantDbFactory, schemaName);
    await storeToken(encrypt(TOKEN, SECRET_KEY));
  });

  afterEach(async () => {
    iam.reset();
    jest.restoreAllMocks();
    await clearTenantSchema(tenantDbFactory, schemaName);
    await clearTenants(publicDb);
  });

  afterAll(async () => {
    delete process.env.NUXT_ADD_DEBUG_LOGS;
    await iam.stop();
    await pool.end();
    await tenantDbFactory.closeAll();
  });

  async function storeToken(token: string) {
    await db()
      .insert(tenantConfig)
      .values({ key: 'iam_registrar_token', value: { token } });
  }

  const seedVersion = (version: number, status: GraphVersionStatus) =>
    db()
      .insert(graphVersions)
      .values({ graphId, version, status, definition: {} });

  async function seedAgent(
    name: string,
    overrides: Partial<typeof agents.$inferInsert> = {},
  ) {
    const [row] = await db()
      .insert(agents)
      .values({
        graphId,
        graphVersion: 1,
        nodeId: `node-${name}`,
        name,
        iamName: `fabc12-${name}`,
        description: 'does things',
        profileName: 'Checker',
        appIds: ['app-1'],
        status: 'pending',
        ...overrides,
      })
      .returning();
    return row;
  }

  /** An agent as a successful registration leaves it, also known to iam. */
  async function seedRegistered(
    name: string,
    overrides: Partial<typeof agents.$inferInsert> = {},
  ) {
    const version = overrides.graphVersion ?? 1;
    const agentId = `fabc12-${name}-v${version}-0-0`;
    const { publicJwk } = derivedKey(`fabc12-${name}`, version);
    const kid = thumbprint(publicJwk.x);
    iam.seed(agentId, kid, ['app-1']);
    return seedAgent(name, {
      status: 'registered',
      agentId,
      subject: `agent:${SLUG}:${agentId}`,
      kid,
      publicJwk,
      registeredAt: new Date(),
      ...overrides,
    });
  }

  async function enqueue(
    type: LifecycleJobType,
    overrides: Partial<typeof flowJobs.$inferInsert> = {},
    version = 1,
  ) {
    return seedFlowJob(tenantDbFactory, schemaName, {
      type,
      graphId,
      graphVersion: version,
      userId: USER,
      input: { graphId, version },
      ...overrides,
    });
  }

  /** Claims the queued job as the lifecycle lane does, then handles it. */
  async function work(using = service) {
    const job = await claims.claimNext(schemaName, 'lifecycle');
    expect(job).not.toBeNull();
    await using.process(job!);
    return jobRow(job!.id);
  }

  async function run(type: LifecycleJobType, attempts = 0) {
    await enqueue(type, { attempts });
    return work();
  }

  async function jobRow(id: string) {
    const [row] = await db().select().from(flowJobs).where(eq(flowJobs.id, id));
    return row;
  }

  /** Makes a rescheduled job claimable without waiting for its backoff. */
  const skipBackoff = () =>
    db().execute(sql`UPDATE flow_jobs SET run_after = NULL`);

  async function versionRow(version = 1) {
    const [row] = await db()
      .select()
      .from(graphVersions)
      .where(
        and(
          eq(graphVersions.graphId, graphId),
          eq(graphVersions.version, version),
        ),
      );
    return row;
  }

  const agentRows = (version = 1) =>
    db()
      .select()
      .from(agents)
      .where(and(eq(agents.graphId, graphId), eq(agents.graphVersion, version)))
      .orderBy(asc(agents.name));

  const retireJobs = () =>
    db().select().from(flowJobs).where(eq(flowJobs.type, 'retire'));

  const archive = () =>
    db().execute(
      sql`UPDATE flow_builder_graphs SET archived_at = now() WHERE id = ${graphId}`,
    );

  const failWith = (status: number, match: string, message = 'broken') => {
    iam.hook = (r) =>
      `${r.method} ${r.path} ${JSON.stringify(r.body)}`.includes(match)
        ? { status, body: { data: { message } } }
        : undefined;
  };

  describe('publish', () => {
    beforeEach(async () => {
      await seedVersion(1, 'publishing');
    });

    it('registers every agent and publishes the version', async () => {
      await seedAgent('alpha');
      await seedAgent('beta', { appIds: [] });

      const job = await run('publish');

      expect(job).toMatchObject({ status: 'completed', error: null });
      expect(iam.calls()).toEqual(['POST ', 'POST ']);
      const { publicJwk } = derivedKey('fabc12-alpha');
      expect(iam.requests[0]).toMatchObject({
        authorization: `Bearer ${TOKEN}`,
        body: {
          name: 'fabc12-alpha',
          version: '1.0.0',
          publicKey: publicJwk,
          applications: ['app-1'],
        },
      });
      const [alpha, beta] = await agentRows();
      expect(alpha).toMatchObject({
        status: 'registered',
        agentId: 'fabc12-alpha-v1-0-0',
        subject: `agent:${SLUG}:fabc12-alpha-v1-0-0`,
        kid: thumbprint(publicJwk.x),
        publicJwk,
        error: null,
      });
      expect(alpha.registeredAt).toBeInstanceOf(Date);
      expect(beta.status).toBe('registered');
      expect(await versionRow()).toMatchObject({
        status: 'published',
        publishedBy: USER,
        publishError: null,
      });
      expect((await versionRow()).publishedAt).toBeInstanceOf(Date);
      expect(await retireJobs()).toEqual([]);
    });

    it('publishes a version without agents without any iam call or token', async () => {
      await db().delete(tenantConfig);

      const job = await run('publish');

      expect(job.status).toBe('completed');
      expect((await versionRow()).status).toBe('published');
      expect(iam.requests).toEqual([]);
    });

    it('deprecates the previous version and queues its retirement', async () => {
      await seedVersion(2, 'published');

      await run('publish');

      expect(await versionRow(2)).toMatchObject({ status: 'deprecated' });
      expect((await versionRow(2)).deprecatedAt).toBeInstanceOf(Date);
      expect((await versionRow()).status).toBe('published');
      expect(await retireJobs()).toMatchObject([
        { graphVersion: 2, userId: USER, input: { graphId, version: 2 } },
      ]);
    });

    it('does not queue retirement while the previous version has a run in progress', async () => {
      await seedVersion(2, 'published');
      await seedFlowJob(tenantDbFactory, schemaName, {
        graphId,
        graphVersion: 2,
        status: 'waiting',
      });

      await run('publish');

      expect((await versionRow(2)).status).toBe('deprecated');
      expect(await retireJobs()).toEqual([]);
    });

    it('reschedules after a partial failure and then registers only what is missing', async () => {
      await seedAgent('alpha');
      await seedAgent('beta');
      failWith(503, 'fabc12-beta');

      const first = await run('publish');

      expect(first).toMatchObject({ status: 'pending', attempts: 1 });
      expect(first.error).toContain('beta');
      const delay = first.runAfter!.getTime() - first.updatedAt.getTime();
      expect(delay).toBeGreaterThan(55_000);
      expect(delay).toBeLessThan(65_000);
      expect((await versionRow()).status).toBe('publishing');
      let [alpha, beta] = await agentRows();
      expect(alpha.status).toBe('registered');
      expect(beta).toMatchObject({ status: 'pending', agentId: null });
      expect(beta.error).toContain('503');

      iam.reset();
      await skipBackoff();
      const second = await work();

      expect(second).toMatchObject({ status: 'completed', error: null });
      expect(iam.requests.map((r) => r.body?.name)).toEqual(['fabc12-beta']);
      [alpha, beta] = await agentRows();
      expect(beta).toMatchObject({ status: 'registered', error: null });
      expect((await versionRow()).status).toBe('published');
    });

    it('fails the publish after the last transient attempt', async () => {
      await seedAgent('alpha');
      failWith(503, 'fabc12-alpha');

      const job = await run('publish', MAX_ATTEMPTS - 1);

      expect(job).toMatchObject({ status: 'failed', attempts: MAX_ATTEMPTS });
      const version = await versionRow();
      expect(version.status).toBe('publish_failed');
      expect(version.publishError).toContain('alpha');
      expect(version.publishError).toContain('503');
      expect((await agentRows())[0]).toMatchObject({ status: 'failed' });
    });

    it('stops a job reclaimed more often than the maximum, without calling iam', async () => {
      await seedAgent('alpha');
      await enqueue('publish', { status: 'running', attempts: MAX_ATTEMPTS });
      await db().execute(
        sql`UPDATE flow_jobs SET updated_at = now() - interval '10 minutes'`,
      );

      const job = await work();

      expect(job.status).toBe('failed');
      expect((await versionRow()).status).toBe('publish_failed');
      expect(iam.requests).toEqual([]);
    });

    it('treats a 409 with our key as registered and updates the applications', async () => {
      await seedAgent('alpha', { appIds: ['app-2'] });
      const kid = thumbprint(derivedKey('fabc12-alpha').publicJwk.x);
      iam.seed('fabc12-alpha-v1-0-0', kid, ['app-1']);

      const job = await run('publish');

      expect(job.status).toBe('completed');
      expect(iam.calls()).toEqual([
        'POST ',
        'GET /fabc12-alpha-v1-0-0',
        'PUT /fabc12-alpha-v1-0-0/applications',
      ]);
      expect(iam.requests[2].body).toEqual({ applications: ['app-2'] });
      expect((await agentRows())[0]).toMatchObject({
        status: 'registered',
        agentId: 'fabc12-alpha-v1-0-0',
        kid,
      });
    });

    it.each([
      [
        'a different key',
        { keys: [{ kid: 'other-kid', revoked: false }], applications: [] },
      ],
      [
        'only revoked keys',
        { keys: [{ kid: 'other-kid', revoked: true }], applications: [] },
      ],
      [
        'another client',
        {
          keys: [{ kid: 'other-kid', revoked: false }],
          applications: [],
          foreign: true,
        },
      ],
    ])('fails at once on a 409 for %s', async (_case, held) => {
      await seedAgent('alpha');
      iam.agents.set('fabc12-alpha-v1-0-0', held);

      const job = await run('publish');

      expect(job).toMatchObject({ status: 'failed', attempts: 1 });
      expect((await versionRow()).status).toBe('publish_failed');
      expect((await versionRow()).publishError).toContain('alpha');
      expect(iam.calls()).not.toContain(
        'PUT /fabc12-alpha-v1-0-0/applications',
      );
    });

    it('keeps the key when iam refuses the applications after a 409', async () => {
      await seedAgent('alpha', { appIds: ['app-2'] });
      const kid = thumbprint(derivedKey('fabc12-alpha').publicJwk.x);
      iam.seed('fabc12-alpha-v1-0-0', kid, ['app-1']);
      failWith(400, 'PUT ');

      const job = await run('publish');

      expect(job.status).toBe('failed');
      // The agent is in iam: abandoning must still find it.
      expect((await agentRows())[0].kid).toBe(kid);
    });

    it('fails at once on a non-transient answer, naming the agent', async () => {
      await seedAgent('alpha');
      failWith(400, 'fabc12-alpha', 'Application app-1 does not exist.');

      const job = await run('publish');

      expect(job.status).toBe('failed');
      expect((await versionRow()).publishError).toBe(
        'agent "alpha": iam register agent failed: iam answered 400: Application app-1 does not exist.',
      );
      expect((await agentRows())[0]).toMatchObject({
        status: 'failed',
        agentId: null,
        // iam refused it: there is nothing of ours to clean up.
        kid: null,
      });
    });

    it('keeps the key it sent when the answer is lost', async () => {
      await seedAgent('alpha');
      failWith(502, 'fabc12-alpha');

      await run('publish');

      expect((await agentRows())[0]).toMatchObject({
        agentId: null,
        kid: thumbprint(derivedKey('fabc12-alpha').publicJwk.x),
      });
    });

    it.each([
      ['no registrar token', async () => {}],
      [
        'the registrar token cannot be decrypted',
        () => storeToken(encrypt(TOKEN, Buffer.alloc(32, 1))),
      ],
    ])('fails at once with "%s"', async (reason, store) => {
      await seedAgent('alpha');
      await db().delete(tenantConfig);
      await store();

      const job = await run('publish');

      expect(job.status).toBe('failed');
      expect((await versionRow()).publishError).toContain(reason);
      expect(iam.requests).toEqual([]);
    });

    it('leaves the job to the instance that took it over', async () => {
      await seedAgent('alpha');
      await seedAgent('beta');
      iam.hook = async () => {
        // Another instance reclaims the job while iam is answering.
        await db().execute(
          sql`UPDATE flow_jobs SET updated_at = clock_timestamp()`,
        );
        return undefined;
      };

      const job = await run('publish');

      expect(job).toMatchObject({ status: 'running', error: null });
      expect(iam.requests).toHaveLength(1);
      expect((await versionRow()).status).toBe('publishing');
      expect((await agentRows())[0].status).toBe('pending');
    });

    it('renews the lease while an iam call is slow', async () => {
      await seedAgent('alpha');
      const seen: number[] = [];
      const updatedAt = async () => {
        const [row] = await db().select().from(flowJobs);
        return row.updatedAt.getTime();
      };
      iam.hook = async () => {
        seen.push(await updatedAt());
        await new Promise((resolve) => setTimeout(resolve, 300));
        seen.push(await updatedAt());
        return undefined;
      };
      await enqueue('publish');

      const job = await work(buildService({ heartbeatMs: 50 }));

      expect(job.status).toBe('completed');
      expect(seen[1]).toBeGreaterThan(seen[0]);
    });

    it('does not publish a flow archived meanwhile, and queues retirement', async () => {
      await seedAgent('alpha');
      await seedAgent('beta');
      iam.hook = async () => {
        await archive();
        return undefined;
      };

      const job = await run('publish');

      expect(job.status).toBe('failed');
      expect(iam.requests).toHaveLength(1);
      expect((await versionRow()).status).toBe('publish_failed');
      expect((await versionRow()).publishError).toContain('archived');
      expect(await retireJobs()).toHaveLength(1);

      iam.hook = () => undefined;
      const retire = await work();

      expect(retire.status).toBe('completed');
      expect((await agentRows()).map((a) => a.status)).toEqual([
        'retired',
        'retired',
      ]);
      expect(iam.agents.get('fabc12-alpha-v1-0-0')!.keys[0].revoked).toBe(true);
    });

    it('does not register an agent that was retired meanwhile', async () => {
      await seedAgent('alpha', { status: 'retired' });

      const job = await run('publish');

      expect(job.status).toBe('failed');
      expect(iam.requests).toEqual([]);
      expect((await agentRows())[0].status).toBe('retired');
    });
  });

  it.each(['published', 'deprecated'] as const)(
    'completes a publish job of a version already %s without any change',
    async (status) => {
      await seedVersion(1, status);

      const job = await run('publish');

      expect(job.status).toBe('completed');
      expect((await versionRow()).status).toBe(status);
    },
  );

  describe('cleanup', () => {
    beforeEach(async () => {
      await seedVersion(1, 'publish_failed');
      await db()
        .update(graphVersions)
        .set({ publishError: 'agent "beta": boom' });
    });

    it('removes the agents from iam and returns the version to draft', async () => {
      await seedRegistered('alpha');
      await seedAgent('beta', { status: 'failed' });

      const job = await run('cleanup');

      expect(job.status).toBe('completed');
      // beta was never sent to iam: nothing to ask about.
      expect(iam.calls()).toEqual(['DELETE /fabc12-alpha-v1-0-0']);
      expect(await agentRows()).toEqual([]);
      expect(await versionRow()).toMatchObject({
        status: 'draft',
        publishError: null,
      });
    });

    it('also removes an agent whose registration answer was lost', async () => {
      const kid = thumbprint(derivedKey('fabc12-alpha').publicJwk.x);
      iam.seed('fabc12-alpha-v1-0-0', kid);
      await seedAgent('alpha', { status: 'failed', kid });

      const job = await run('cleanup');

      expect(job.status).toBe('completed');
      expect(iam.agents.size).toBe(0);
      expect(await agentRows()).toEqual([]);
    });

    it('does not delete an agent that holds a key we did not create', async () => {
      iam.seed('fabc12-alpha-v1-0-0', 'other-kid');
      await seedAgent('alpha', { status: 'failed', kid: 'our-kid' });

      const job = await run('cleanup');

      expect(job.status).toBe('completed');
      expect(iam.agents.size).toBe(1);
      expect(iam.calls()).not.toContain('DELETE /fabc12-alpha-v1-0-0');
    });

    it('needs no token when nothing was ever sent to iam', async () => {
      await db().delete(tenantConfig);
      await seedAgent('alpha', { status: 'failed' });

      const job = await run('cleanup');

      expect(job.status).toBe('completed');
      expect((await versionRow()).status).toBe('draft');
    });

    it('stays publish_failed while a delete keeps failing', async () => {
      await seedRegistered('alpha');
      await seedRegistered('beta');
      failWith(500, 'DELETE /fabc12-beta');

      const first = await run('cleanup');

      expect(first).toMatchObject({ status: 'pending', attempts: 1 });
      expect(first.runAfter).toBeInstanceOf(Date);
      let [alpha, beta] = await agentRows();
      expect(alpha).toMatchObject({
        status: 'pending',
        agentId: null,
        subject: null,
        kid: null,
        publicJwk: null,
        registeredAt: null,
      });
      // No longer claimed to be registered, but still known.
      expect(beta).toMatchObject({
        status: 'pending',
        agentId: 'fabc12-beta-v1-0-0',
      });
      expect(beta.kid).not.toBeNull();
      expect(await versionRow()).toMatchObject({
        status: 'publish_failed',
        publishError: 'agent "beta": boom',
      });

      await db().execute(
        sql`UPDATE flow_jobs SET run_after = NULL, attempts = ${MAX_ATTEMPTS - 1}`,
      );
      const last = await work();

      expect(last.status).toBe('failed');
      [alpha, beta] = await agentRows();
      expect(beta.agentId).toBe('fabc12-beta-v1-0-0');
      const version = await versionRow();
      expect(version.status).toBe('publish_failed');
      expect(version.publishError).toContain('beta');
      expect(version.publishError).toContain('500');
    });

    it('stops claiming an agent is registered before asking iam to delete it', async () => {
      const alpha = await seedRegistered('alpha');
      let during: unknown;
      iam.hook = async () => {
        // What a crash at this point would leave behind.
        [during] = await agentRows();
        return undefined;
      };

      await run('cleanup');

      expect(during).toMatchObject({
        status: 'pending',
        agentId: alpha.agentId,
        kid: alpha.kid,
      });
    });

    /** An abandon that gave up, the delete having taken effect or not. */
    async function failedAbandon(deleted: boolean) {
      await seedRegistered('alpha');
      iam.hook = (r) => {
        if (r.method !== 'DELETE') return undefined;
        if (deleted) iam.agents.clear();
        return { status: 502 };
      };
      const job = await run('cleanup', MAX_ATTEMPTS - 1);
      expect(job.status).toBe('failed');
      iam.hook = () => undefined;
      iam.requests = [];
    }

    const outcomes = [
      ['still in iam', false],
      ['already deleted, the answer lost', true],
    ] as const;

    it.each(outcomes)(
      'lets a retried publish register an agent %s',
      async (_case, deleted) => {
        await failedAbandon(deleted);
        // home's Retry.
        await db().update(graphVersions).set({ status: 'publishing' });

        const job = await run('publish');

        expect(job.status).toBe('completed');
        expect(iam.calls()).toEqual(['POST ']);
        expect(iam.agents.has('fabc12-alpha-v1-0-0')).toBe(true);
        expect((await agentRows())[0]).toMatchObject({
          status: 'registered',
          agentId: 'fabc12-alpha-v1-0-0',
        });
        expect((await versionRow()).status).toBe('published');
      },
    );

    it.each(outcomes)(
      'lets a later abandon finish for an agent %s',
      async (_case, deleted) => {
        await failedAbandon(deleted);

        const job = await run('cleanup');

        expect(job.status).toBe('completed');
        expect(iam.calls()).toEqual(['DELETE /fabc12-alpha-v1-0-0']);
        expect(iam.agents.size).toBe(0);
        expect(await agentRows()).toEqual([]);
        expect((await versionRow()).status).toBe('draft');
      },
    );

    it('reschedules when there is no token to remove agents with', async () => {
      await seedRegistered('alpha');
      await db().delete(tenantConfig);

      const job = await run('cleanup');

      expect(job).toMatchObject({ status: 'pending', attempts: 1 });
      expect(job.error).toContain('no registrar token');
      expect((await versionRow()).status).toBe('publish_failed');
    });
  });

  it.each(['publishing', 'published', 'deprecated'] as const)(
    'never cleans up a version that is %s',
    async (status) => {
      await seedVersion(1, status);
      await seedRegistered('alpha');

      const job = await run('cleanup');

      expect(job.status).toBe('failed');
      expect(iam.requests).toEqual([]);
      expect(await agentRows()).toHaveLength(1);
      expect((await versionRow()).status).toBe(status);
    },
  );

  describe('retire', () => {
    it('revokes every key and marks the agents retired', async () => {
      await seedVersion(1, 'deprecated');
      const alpha = await seedRegistered('alpha');
      await seedAgent('beta', { status: 'failed' });

      const job = await run('retire');

      expect(job.status).toBe('completed');
      expect(iam.calls()).toEqual([
        `POST /fabc12-alpha-v1-0-0/keys/${alpha.kid}/revoke`,
      ]);
      expect(iam.requests[0].body).toEqual({ reason: 'flow version retired' });
      const rows = await agentRows();
      expect(rows.map((a) => a.status)).toEqual(['retired', 'retired']);
      expect(rows.every((a) => a.retiredAt instanceof Date)).toBe(true);
      // Kept for the audit trail.
      expect(rows[0].agentId).toBe('fabc12-alpha-v1-0-0');
    });

    it('revokes the key of an agent whose registration answer was lost', async () => {
      await seedVersion(1, 'publish_failed');
      await archive();
      const kid = thumbprint(derivedKey('fabc12-alpha').publicJwk.x);
      iam.seed('fabc12-alpha-v1-0-0', kid);
      await seedAgent('alpha', { status: 'failed', kid });

      const job = await run('retire');

      expect(job.status).toBe('completed');
      expect(iam.agents.get('fabc12-alpha-v1-0-0')!.keys[0].revoked).toBe(true);
    });

    it('counts an agent iam no longer knows as revoked', async () => {
      await seedVersion(1, 'deprecated');
      await seedRegistered('alpha');
      iam.agents.clear();

      const job = await run('retire');

      expect(job.status).toBe('completed');
      expect((await agentRows())[0].status).toBe('retired');
    });

    it('does nothing for a version without agents, and can run twice', async () => {
      await seedVersion(1, 'deprecated');

      expect((await run('retire')).status).toBe('completed');
      expect((await run('retire')).status).toBe('completed');
      expect(iam.requests).toEqual([]);
    });

    it('reschedules a failed revoke, leaving that agent retiring', async () => {
      await seedVersion(1, 'deprecated');
      await seedRegistered('alpha');
      await seedRegistered('beta');
      failWith(500, 'POST /fabc12-alpha');

      const first = await run('retire');

      expect(first).toMatchObject({ status: 'pending', attempts: 1 });
      expect(first.error).toContain('alpha');
      expect((await agentRows()).map((a) => a.status)).toEqual([
        'retiring',
        'retired',
      ]);

      // The publish limit does not end a retire job: its keys are still live.
      iam.reset();
      await skipBackoff();
      await db().execute(
        sql`UPDATE flow_jobs SET attempts = ${MAX_ATTEMPTS - 1}`,
      );
      failWith(500, 'POST /fabc12-alpha');
      expect(await work()).toMatchObject({
        status: 'pending',
        attempts: MAX_ATTEMPTS,
      });

      iam.reset();
      await skipBackoff();
      await db().execute(
        sql`UPDATE flow_jobs SET attempts = ${RETIRE_MAX_ATTEMPTS - 1}`,
      );
      failWith(500, 'POST /fabc12-alpha');
      const last = await work();

      expect(last.status).toBe('failed');
      expect((await agentRows())[0]).toMatchObject({ status: 'retiring' });
      expect((await agentRows())[0].error).toContain('500');
    });

    it('takes over a retire job that passed the publish limit', async () => {
      await seedVersion(1, 'deprecated');
      await seedRegistered('alpha');
      await enqueue('retire', { status: 'running', attempts: MAX_ATTEMPTS });
      await db().execute(
        sql`UPDATE flow_jobs SET updated_at = now() - interval '10 minutes'`,
      );

      expect((await work()).status).toBe('completed');
      expect((await agentRows())[0].status).toBe('retired');
    });

    it('does not count a foreign 404 as revoked', async () => {
      await seedVersion(1, 'deprecated');
      await seedRegistered('alpha');
      failWith(404, 'revoke', 'Page not found');

      const job = await run('retire');

      expect(job.status).toBe('pending');
      expect((await agentRows())[0].status).toBe('retiring');
    });

    it('retires the published version of an archived flow', async () => {
      await seedVersion(1, 'published');
      await archive();
      await seedRegistered('alpha');

      expect((await run('retire')).status).toBe('completed');
      expect((await agentRows())[0].status).toBe('retired');
    });

    it.each(['publishing', 'published', 'publish_failed'] as const)(
      'refuses to retire a %s version of a live flow',
      async (status) => {
        await seedVersion(1, status);
        await seedRegistered('alpha');

        const job = await run('retire');

        expect(job.status).toBe('failed');
        expect(iam.requests).toEqual([]);
        expect((await agentRows())[0].status).toBe('registered');
      },
    );

    it('succeeds when cleanup removes the agent it is revoking', async () => {
      await seedVersion(1, 'publish_failed');
      await archive();
      await seedRegistered('alpha');
      iam.hook = async () => {
        // What a concurrent cleanup writes once iam deleted the agent.
        await db()
          .update(agents)
          .set({ agentId: null, subject: null, kid: null, publicJwk: null });
        return undefined;
      };

      const job = await run('retire');

      expect(job.status).toBe('completed');
      expect((await agentRows())[0].status).toBe('retired');
    });

    it('and cleanup can act on the same agents at once', async () => {
      await seedVersion(1, 'publish_failed');
      await archive();
      for (const name of ['alpha', 'beta', 'gamma']) await seedRegistered(name);
      const cleanup = await enqueue('cleanup');
      const retire = await enqueue('retire');
      const jobs = [
        await claims.claimNext(schemaName, 'lifecycle'),
        await claims.claimNext(schemaName, 'lifecycle'),
      ];

      await Promise.all(jobs.map((job) => buildService().process(job!)));

      expect((await jobRow(cleanup.id)).status).toBe('completed');
      expect((await jobRow(retire.id)).status).toBe('completed');
      expect(await agentRows()).toEqual([]);
      expect((await versionRow()).status).toBe('draft');
    });
  });

  it('never logs or stores the registrar token or a private key', async () => {
    await seedVersion(1, 'publishing');
    await seedAgent('alpha');
    await seedAgent('beta');
    // iam echoes the token back in its error.
    failWith(400, 'fabc12-beta', `bad token ${TOKEN}`);
    await run('publish');
    await db().execute(sql`UPDATE flow_jobs SET status = 'completed'`);
    failWith(500, 'DELETE', `still ${TOKEN}`);
    await run('cleanup');

    const stored = JSON.stringify([
      await db().select().from(flowJobs),
      await db().select().from(agents),
      await db().select().from(graphVersions),
    ]);
    const { privateKey } = derivedKey('fabc12-alpha');
    const der = privateKey.export({ format: 'der', type: 'pkcs8' });
    const seed = der.subarray(der.length - 32);
    const secrets = [
      TOKEN,
      seed.toString('hex'),
      seed.toString('base64'),
      seed.toString('base64url'),
      MASTER.toString('hex'),
      SECRET_KEY.toString('hex'),
    ];
    expect(logged.length).toBeGreaterThan(0);
    for (const secret of secrets) {
      expect(logged.join('\n')).not.toContain(secret);
      expect(stored).not.toContain(secret);
    }
  });
});
