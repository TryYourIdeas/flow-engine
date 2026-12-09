import { createServer, type Server } from 'node:http';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AgentConfig } from '../../config/config';
import { ContainerLauncher, type StartSpec } from './container-launcher';

interface HostConfigBody {
  ReadonlyRootfs?: boolean;
  CapDrop?: string[];
  SecurityOpt?: string[];
  Memory?: number;
  NanoCpus?: number;
  PidsLimit?: number;
  RestartPolicy?: { Name: string };
  Binds?: string[];
  Privileged?: boolean;
  NetworkMode?: string;
}
interface Body {
  Name?: string;
  Driver?: string;
  Internal?: boolean;
  Labels?: Record<string, string>;
  Image?: string;
  User?: string;
  Env?: string[];
  HostConfig?: HostConfigBody;
}
interface Req {
  method: string;
  path: string;
  body: Body | null;
}

const root = mkdtempSync(join(tmpdir(), 'launcher-test-'));
const socket = join(root, 'docker.sock');
const runDir = join(root, 'run');
let server: Server;
let requests: Req[];
let failContainerCreate = false;
let failContainerRemove = false;
let missingOnRemove = false;
let networkName = '';
let existing: { containers: string[]; networks: string[] } = {
  containers: [],
  networks: [],
};

const cfg: AgentConfig = {
  image: 'sha256:image',
  dockerSocket: socket,
  runDir,
  instance: 'engine-a',
  stepTimeoutSec: 300,
  maxReplyBytes: 262144,
  memoryBytes: 536870912,
  cpus: 1,
  pidsLimit: 256,
  homeTenantUrlTemplate: 'https://{tenant}.example.com',
  iamIssuer: 'https://iam.example.com',
};

const spec = (over: Partial<StartSpec> = {}): StartSpec => ({
  tenant: 'acme',
  agentId: 'fabcde-helper-v3-0-0',
  description: 'Helps',
  systemPrompt: 'PROMPT-TEXT',
  runSecret: 'RUN-SECRET-VALUE',
  apiKey: 'sk-MODEL-KEY',
  model: 'claude-haiku-5-5',
  baseUrl: 'https://gateway.example.com',
  maxRunSec: 360,
  debug: false,
  ...over,
});

beforeAll(async () => {
  mkdirSync(runDir);
  server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      const url = new URL(req.url!, 'http://docker');
      const path = url.pathname.replace(/^\/v[\d.]+/, '');
      requests.push({
        method: req.method!,
        path: path + url.search,
        body: text ? (JSON.parse(text) as Body) : null,
      });
      const json = (status: number, body: unknown) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(body));
      };
      if (req.method === 'POST' && path === '/networks/create') {
        networkName = (JSON.parse(text) as { Name: string }).Name;
        return json(201, { Id: 'net-1' });
      }
      if (req.method === 'POST' && path === '/containers/create') {
        return failContainerCreate
          ? json(500, { message: 'no' })
          : json(201, { Id: 'ctr-1' });
      }
      if (req.method === 'POST' && path.endsWith('/start'))
        return json(204, {});
      if (req.method === 'GET' && path === '/containers/ctr-1/json') {
        return json(200, {
          NetworkSettings: {
            Networks: { [networkName]: { IPAddress: '172.30.0.2' } },
          },
        });
      }
      if (req.method === 'GET' && path === '/containers/json')
        return json(
          200,
          existing.containers.map((Id) => ({ Id })),
        );
      if (req.method === 'GET' && path === '/networks')
        return json(
          200,
          existing.networks.map((Id) => ({ Id })),
        );
      if (req.method === 'DELETE' && path.startsWith('/containers/')) {
        if (failContainerRemove) return json(500, { message: 'busy' });
        return missingOnRemove ? json(404, { message: 'gone' }) : json(204, {});
      }
      if (req.method === 'DELETE' && path.startsWith('/networks/')) {
        return missingOnRemove ? json(404, { message: 'gone' }) : json(204, {});
      }
      return json(404, { message: 'unexpected' });
    });
  });
  await new Promise<void>((resolve) => server.listen(socket, resolve));
});
afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));
beforeEach(() => {
  for (const entry of readdirSync(runDir)) {
    rmSync(join(runDir, entry), { recursive: true, force: true });
  }
  requests = [];
  failContainerCreate = false;
  failContainerRemove = false;
  missingOnRemove = false;
  existing = { containers: [], networks: [] };
});

const launcher = () => new ContainerLauncher(cfg, 1234, 5678);
const created = () =>
  requests.find((r) => r.path.startsWith('/containers/create'))!;

describe('ContainerLauncher.start', () => {
  it('creates a labelled network of its own, then the container, then starts it', async () => {
    await launcher().start(spec());
    const order = requests.map((r) => `${r.method} ${r.path.split('?')[0]}`);
    expect(order.slice(0, 4)).toEqual([
      'POST /networks/create',
      'POST /containers/create',
      'POST /containers/ctr-1/start',
      'GET /containers/ctr-1/json',
    ]);
    const network = requests[0].body!;
    expect(network.Driver).toBe('bridge');
    expect(network.Labels).toEqual({ 'tryyourideas.flow-engine': 'engine-a' });
    expect(network.Internal).not.toBe(true);
  });

  it('creates the container with exactly the fixed options', async () => {
    const running = await launcher().start(spec());
    const body = created().body!;
    expect(body.Image).toBe('sha256:image');
    expect(body.User).toBe('1234:5678');
    expect(body.Labels).toEqual({ 'tryyourideas.flow-engine': 'engine-a' });
    const host = body.HostConfig!;
    expect(host.ReadonlyRootfs).toBe(true);
    expect(host.CapDrop).toEqual(['ALL']);
    expect(host.SecurityOpt).toEqual(['no-new-privileges']);
    expect(host.Memory).toBe(536870912);
    expect(host.NanoCpus).toBe(1_000_000_000);
    expect(host.PidsLimit).toBe(256);
    expect(host.RestartPolicy).toEqual({ Name: 'no' });
    expect(host.Binds).toEqual([`${running.dir}:/run/agent:ro`]);
    expect(host).not.toHaveProperty('PortBindings');
    expect(host).not.toHaveProperty('Tmpfs');
    expect(host.Privileged).not.toBe(true);
    expect(JSON.stringify(body)).not.toMatch(/unconfined/);
    expect(host.NetworkMode).toBe(requests[0].body!.Name);
  });

  it('sets the environment of the design and nothing secret', async () => {
    const running = await launcher().start(spec());
    const env = Object.fromEntries(
      (created().body!.Env as string[]).map((e) => [
        e.slice(0, e.indexOf('=')),
        e.slice(e.indexOf('=') + 1),
      ]),
    );
    expect(env).toEqual({
      AGENT_ID: 'fabcde-helper-v3-0-0',
      TENANT_ID: 'acme',
      AGENT_DESCRIPTION: 'Helps',
      AGENT_SYSTEM_PROMPT_FILE: '/run/agent/system-prompt',
      A2A_RUN_SECRET_FILE: '/run/agent/run-secret',
      ANTHROPIC_API_KEY_FILE: '/run/agent/api-key',
      ANTHROPIC_MODEL: 'claude-haiku-5-5',
      ANTHROPIC_BASE_URL: 'https://gateway.example.com',
      PUBLIC_BASE_URL: `http://${running.name}:8080`,
      AGENT_MAX_RUN_SEC: '360',
      NUXT_ADD_DEBUG_LOGS: 'false',
    });
    const all = JSON.stringify(created().body);
    for (const secret of ['PROMPT-TEXT', 'RUN-SECRET-VALUE', 'sk-MODEL-KEY']) {
      expect(all).not.toContain(secret);
    }
  });

  it('leaves ANTHROPIC_BASE_URL out when there is none, and passes debug on', async () => {
    await launcher().start(spec({ baseUrl: null, debug: true }));
    const env = created().body!.Env as string[];
    expect(env.some((e) => e.startsWith('ANTHROPIC_BASE_URL'))).toBe(false);
    expect(env).toContain('NUXT_ADD_DEBUG_LOGS=true');
  });

  it('writes the private run folder and its three files, plus the extra ones', async () => {
    const running = await launcher().start(
      spec({
        extraFiles: { 'ca.pem': 'CERT' },
        extraEnv: { NODE_EXTRA_CA_CERTS: '/run/agent/ca.pem' },
      }),
    );
    expect(running.dir.startsWith(join(runDir, 'engine-a-'))).toBe(true);
    expect(statSync(running.dir).mode & 0o777).toBe(0o700);
    expect(readFileSync(join(running.dir, 'system-prompt'), 'utf8')).toBe(
      'PROMPT-TEXT',
    );
    expect(readFileSync(join(running.dir, 'run-secret'), 'utf8')).toBe(
      'RUN-SECRET-VALUE',
    );
    expect(readFileSync(join(running.dir, 'api-key'), 'utf8')).toBe(
      'sk-MODEL-KEY',
    );
    for (const file of ['system-prompt', 'run-secret', 'api-key', 'ca.pem']) {
      expect(statSync(join(running.dir, file)).mode & 0o777).toBe(0o600);
    }
    expect(created().body!.Env).toContain(
      'NODE_EXTRA_CA_CERTS=/run/agent/ca.pem',
    );
  });

  it('returns the container address on its own network', async () => {
    const running = await launcher().start(spec());
    expect(running).toMatchObject({
      id: 'ctr-1',
      networkId: 'net-1',
      address: 'http://172.30.0.2:8080',
    });
  });

  it('removes the network and the folder when creating the container fails', async () => {
    failContainerCreate = true;
    await expect(launcher().start(spec())).rejects.toThrow();
    expect(
      requests.some(
        (r) => r.method === 'DELETE' && r.path.startsWith('/networks/net-1'),
      ),
    ).toBe(true);
    expect(
      readdirSync(runDir).filter((n) => n.startsWith('engine-a-')),
    ).toEqual([]);
  });
});

describe('ContainerLauncher.stop', () => {
  it('removes container, network and folder', async () => {
    const l = launcher();
    const running = await l.start(spec());
    requests = [];
    await l.stop(running);
    expect(requests.map((r) => `${r.method} ${r.path.split('?')[0]}`)).toEqual([
      'DELETE /containers/ctr-1',
      'DELETE /networks/net-1',
    ]);
    expect(requests[0].path).toContain('force=true');
    expect(existsSync(running.dir)).toBe(false);
  });

  it('still removes network and folder when the container removal fails, and then reports it', async () => {
    const l = launcher();
    const running = await l.start(spec());
    requests = [];
    failContainerRemove = true;
    await expect(l.stop(running)).rejects.toThrow();
    expect(requests.some((r) => r.path.startsWith('/networks/net-1'))).toBe(
      true,
    );
    expect(existsSync(running.dir)).toBe(false);
  });

  it('ignores things that are already gone', async () => {
    const l = launcher();
    const running = await l.start(spec());
    missingOnRemove = true;
    await expect(l.stop(running)).resolves.toBeUndefined();
  });
});

describe('ContainerLauncher.removeLeftovers', () => {
  it("removes labelled containers and networks and only this engine's folders", async () => {
    existing = { containers: ['c-old'], networks: ['n-old'] };
    mkdirSync(join(runDir, 'engine-a-0123456789ab'));
    mkdirSync(join(runDir, 'engine-a-2-0123456789ab'));
    mkdirSync(join(runDir, 'engine-b-keep'));
    mkdirSync(join(runDir, 'unrelated'));
    await launcher().removeLeftovers();
    const list = requests.filter((r) => r.method === 'GET');
    for (const r of list) {
      expect(decodeURIComponent(r.path)).toContain(
        'tryyourideas.flow-engine=engine-a',
      );
    }
    expect(
      requests.some(
        (r) => r.method === 'DELETE' && r.path.startsWith('/containers/c-old'),
      ),
    ).toBe(true);
    expect(
      requests.some(
        (r) => r.method === 'DELETE' && r.path.startsWith('/networks/n-old'),
      ),
    ).toBe(true);
    const left = readdirSync(runDir);
    expect(left).toContain('engine-b-keep');
    expect(left).toContain('unrelated');
    // another engine whose name starts with this one's is not ours
    expect(left).toContain('engine-a-2-0123456789ab');
    expect(left).not.toContain('engine-a-0123456789ab');
  });

  it('creates the run folder when the server has none yet', async () => {
    const fresh = join(runDir, 'does', 'not', 'exist');
    await new ContainerLauncher(
      { ...cfg, runDir: fresh },
      1234,
      5678,
    ).removeLeftovers();
    expect(existsSync(fresh)).toBe(true);
  });
});
