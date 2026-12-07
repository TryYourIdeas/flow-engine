// The services answer untyped JSON, which these tests assert on as it is.
/* eslint-disable @typescript-eslint/no-unsafe-member-access */
/** Brings up Postgres, `iam`, `home` and flow-engine and seeds two tenants. */
import { generateKeyPairSync } from 'node:crypto';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import {
  ENGINE_DIR,
  HOME_DIR,
  IAM_DIR,
  Service,
  Workspace,
  freePort,
  killEverything,
  request,
  run,
  startPostgres,
  until,
  type Database,
} from './harness';

export const TENANT = 'acme';
export const LEGACY_TENANT = 'legacyco';
export const OWNER_EMAIL = 'owner@acme.example.test';
export const LEGACY_OWNER_EMAIL = 'owner@legacyco.example.test';
export const LEGACY_FLOW = 'Flow created before versions';
/** `home` outside production names port 3000 in resource URIs, wherever it listens. */
export const HOME_RESOURCE = `http://${TENANT}.localhost:3000`;
const ENGINE_BUILD = '.tmp/e2e-dist';

export interface Stack {
  workspace: Workspace;
  db: Database;
  ports: { iam: number; home: number; engine: number };
  issuer: string;
  masterSecret: Buffer;
  iam: Service;
  home: Service;
  engine: Service;
  iamClient: { id: string; secret: string };
  /** Requests received by the stand-in for iam's mail service. */
  mailCalls: () => number;
  waitForIam: () => Promise<unknown>;
  stop: () => Promise<void>;
}

/**
 * The legacy tenant: its schema is migrated only up to the migration before
 * 0015 and given a flow, as a tenant that exists before this change would be.
 */
async function seedLegacyTenant(db: Database): Promise<void> {
  const source = path.join(HOME_DIR, 'server/db/migrations/tenant');
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'flow-e2e-0014-'));
  fs.cpSync(source, folder, { recursive: true });
  const journalFile = path.join(folder, 'meta/_journal.json');
  const journal = JSON.parse(fs.readFileSync(journalFile, 'utf8')) as {
    entries: { tag: string }[];
  };
  const cut = journal.entries.findIndex((e) => e.tag.startsWith('0015_'));
  if (cut < 0) throw new Error('home has no tenant migration 0015');
  journal.entries = journal.entries.slice(0, cut);
  fs.writeFileSync(journalFile, JSON.stringify(journal));

  const schema = `tenant_${LEGACY_TENANT}`;
  const client = await db.connect('home', schema);
  try {
    await client.query(
      `INSERT INTO public.tenants (slug, schema_name, company_name) VALUES ($1, $2, 'Legacy Co')`,
      [LEGACY_TENANT, schema],
    );
    await client.query(`CREATE SCHEMA ${schema}`);
    await migrate(drizzle(client), {
      migrationsFolder: folder,
      migrationsSchema: schema,
    });
    const user = await client.query<{ id: string }>(
      `INSERT INTO users (email, name, approved_at, profile_id)
       SELECT $1, 'Legacy Owner', now(), id FROM profiles WHERE name = 'admin'
       RETURNING id`,
      [LEGACY_OWNER_EMAIL],
    );
    const definition = {
      version: 1,
      nodes: [
        {
          id: 'llm-1',
          type: 'llm',
          position: { x: 0, y: 0 },
          data: {
            systemPrompt: 'greet',
            provider: 'anthropic',
            model: 'fake',
            temperature: 0,
          },
        },
      ],
      edges: [],
      viewport: { x: 0, y: 0, zoom: 1 },
    };
    await client.query(
      `INSERT INTO flow_builder_graphs (name, definition, created_by) VALUES ($1, $2, $3)`,
      [LEGACY_FLOW, JSON.stringify(definition), user.rows[0].id],
    );
  } finally {
    await client.end();
    fs.rmSync(folder, { recursive: true, force: true });
  }
}

export async function startStack(): Promise<Stack> {
  const workspace = new Workspace();
  const services: Service[] = [];
  let database: Database | undefined;
  let sink: http.Server | undefined;
  const stop = async () => {
    for (const service of [...services].reverse()) await service.stop();
    killEverything();
    sink?.close();
    database?.remove();
    fs.rmSync(path.join(ENGINE_DIR, ENGINE_BUILD), {
      recursive: true,
      force: true,
    });
  };

  try {
    database = await startPostgres(workspace);
    const db = database;
    const admin = await db.connect('postgres');
    await admin.query('CREATE DATABASE home');
    await admin.query('CREATE DATABASE iam');
    await admin.end();

    let mailCalls = 0;
    sink = http.createServer((_req, res) => {
      mailCalls++;
      res.end('{}');
    });
    await new Promise<void>((r) => sink!.listen(0, '127.0.0.1', r));
    const sinkPort = (sink.address() as { port: number }).port;

    const ports = {
      iam: await freePort(),
      home: await freePort(),
      engine: await freePort(),
    };
    const issuer = `http://localhost:${ports.iam}`;
    const iamUrl = `http://127.0.0.1:${ports.iam}`;
    const authzKey = workspace.secret();
    const adminApiKey = workspace.secret();
    const tenantSecretKey = workspace.secret();
    const masterSecretHex = workspace.secret();
    const jwtKey = generateKeyPairSync('rsa', { modulusLength: 2048 })
      .privateKey.export({ type: 'pkcs8', format: 'pem' })
      .toString();

    const nuxtDev = (port: number) => [
      'npx',
      'nuxt',
      'dev',
      '--port',
      String(port),
      '--host',
      '127.0.0.1',
      '--dotenv',
      workspace.emptyEnvFile,
    ];

    const iam = new Service(
      workspace,
      'iam',
      nuxtDev(ports.iam),
      IAM_DIR,
      workspace.env(
        'iam',
        {
          DATABASE_URL: db.url('iam'),
          IAM_JWT_PRIVATE_KEY: jwtKey,
          IAM_JWT_KEY_ID: 'e2e-key',
          IAM_ISSUER: issuer,
          ADMIN_EMAIL: 'admin@example.test',
          ADMIN_API_KEY: adminApiKey,
          NOTIFY_URL: `http://127.0.0.1:${sinkPort}/notify`,
          NOTIFY_API_KEY: 'e2e-notify',
          IAM_TENANT_REGISTRY_ENFORCE: 'true',
          HOME_AUTHZ_URL: `http://127.0.0.1:${ports.home}`,
          HOME_AUTHZ_API_KEY: authzKey,
          HOME_AUTHZ_TIMEOUT_MS: '30000',
          NUXT_HMR_PORT: String(await freePort()),
          NUXT_ADD_DEBUG_LOGS: 'true',
        },
        IAM_DIR,
      ),
    );
    services.push(iam);
    const waitForIam = () =>
      until(
        'iam',
        async () => {
          if (iam.exited) throw new Error('iam exited, see iam.log');
          const reply = await request(
            ports.iam,
            'GET',
            '/.well-known/jwks.json',
          );
          if (reply.status !== 200) return false;
          // iam answers before it has created its tables (Nitro does not
          // await plugins).
          const check = await db.connect('iam');
          try {
            const found = await check.query<{ ready: boolean }>(
              `SELECT to_regclass('agent_audit_events') IS NOT NULL AS ready`,
            );
            return found.rows[0].ready;
          } finally {
            await check.end();
          }
        },
        240_000,
      );
    iam.start();
    await waitForIam();

    const created = await request(ports.iam, 'POST', '/api/admin-api/clients', {
      headers: { 'x-admin-api-key': adminApiKey },
      body: { name: 'E2E', contactEmail: 'client@example.test' },
    });
    if (created.status !== 200) {
      throw new Error(`could not create the iam client: ${created.status}`);
    }
    const iamClient = {
      id: created.body.clientId as string,
      secret: created.body.clientSecret as string,
    };
    // The client's applications are managed in iam's admin pages.
    const iamDb = await db.connect('iam');
    await iamDb.query(
      `INSERT INTO client_applications (client_id, application_key, service_path)
       VALUES ($1, 'home', '/'), ($1, 'billing', '/billing')`,
      [iamClient.id],
    );
    await iamDb.end();

    const homeEnv = workspace.env(
      'home',
      {
        DATABASE_URL: db.url('home'),
        NUXT_CONTENT_DATABASE_URL: db.url('home'),
        NUXT_SESSION_PASSWORD: workspace.secret(),
        NUXT_IAM_URL: iamUrl,
        NUXT_IAM_APP_ID: 'e2e-admin-app',
        NUXT_IAM_APP_SECRET: workspace.secret(),
        NUXT_IAM_CLIENT_API_ID: iamClient.id,
        NUXT_IAM_CLIENT_API_SECRET: iamClient.secret,
        NUXT_TENANT_SECRET_ENCRYPTION_KEY: tenantSecretKey,
        NUXT_AUTHZ_API_KEY: authzKey,
        ADMIN_EMAIL: 'admin@example.test',
        API_KEY: workspace.secret(),
        ANTHROPIC_BASE_URL: 'http://127.0.0.1:1',
        FLOW_ENGINE_URL: `http://127.0.0.1:${ports.engine}`,
        TASKS_RUNNER_ENABLED: 'false',
        ALLOW_TENANT_TEST_LOGIN: 'true',
        NUXT_ADD_DEBUG_LOGS: 'true',
      },
      HOME_DIR,
    );
    const script = (name: string, args: string[] = []) =>
      run(
        workspace,
        `home-${name.replace(/\W/g, '-')}`,
        ['npm', 'run', name, ...args],
        HOME_DIR,
        homeEnv,
      );
    await script('db:migrate');
    await script('db:provision-tenant', [
      '--',
      '--slug',
      TENANT,
      '--name',
      'Acme',
      '--owner-name',
      'Acme Owner',
      '--owner-email',
      OWNER_EMAIL,
    ]);
    await seedLegacyTenant(db);
    await script('db:migrate-tenants');

    const home = new Service(
      workspace,
      'home',
      nuxtDev(ports.home),
      HOME_DIR,
      homeEnv,
    );
    services.push(home);
    home.start();
    await until(
      'home',
      async () => {
        if (home.exited) throw new Error('home exited, see home.log');
        const reply = await request(
          ports.home,
          'POST',
          '/api/auth/iam/test-login',
          { host: `${TENANT}.localhost`, body: { email: OWNER_EMAIL } },
        );
        return reply.status === 200;
      },
      300_000,
    );

    await run(
      workspace,
      'engine-build',
      [
        'npx',
        'tsc',
        '-p',
        'tsconfig.build.json',
        '--outDir',
        ENGINE_BUILD,
        '--incremental',
        'false',
      ],
      ENGINE_DIR,
      workspace.env('engine-build', {}),
    );
    const built = path.join(ENGINE_DIR, ENGINE_BUILD);
    const main = ['src/main.js', 'main.js']
      .map((file) => path.join(built, file))
      .find((file) => fs.existsSync(file));
    if (!main) throw new Error('the flow-engine build has no main.js');
    const engine = new Service(
      workspace,
      'engine',
      ['node', main],
      // Not the repository: its .env must not be read.
      workspace.dir,
      workspace.env('engine', {
        DATABASE_URL: db.url('home'),
        PORT: String(ports.engine),
        AGENT_KEY_MASTER_SECRET: masterSecretHex,
        NUXT_TENANT_SECRET_ENCRYPTION_KEY: tenantSecretKey,
        IAM_URL: iamUrl,
        IAM_CLIENT_ID: iamClient.id,
        IAM_HTTP_TIMEOUT_MS: '30000',
        LIFECYCLE_JOB_MAX_ATTEMPTS: '2',
        NUXT_ADD_DEBUG_LOGS: 'true',
      }),
    );
    services.push(engine);
    engine.start();
    await until('flow-engine', async () => {
      if (engine.exited) throw new Error('flow-engine exited, see engine.log');
      return (await request(ports.engine, 'GET', '/health')).status === 200;
    });

    return {
      workspace,
      db,
      ports,
      issuer,
      masterSecret: Buffer.from(masterSecretHex, 'hex'),
      iam,
      home,
      engine,
      iamClient,
      mailCalls: () => mailCalls,
      waitForIam,
      stop,
    };
  } catch (err) {
    await stop();
    console.error(`service logs: ${workspace.dir}`);
    throw err;
  }
}
