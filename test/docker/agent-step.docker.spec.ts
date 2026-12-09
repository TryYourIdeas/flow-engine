// Runs the launcher and the A2A client against the real agent image.
// Needs Docker and the image: AGENT_TEST_IMAGE (default agent-container:compose-test).
// Never part of `npm test`: run it with `npm run test:docker`.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AgentConfig } from '../../src/config/config';
import { sendMessage, waitReady } from '../../src/agent-runtime/a2a-client';
import {
  ContainerLauncher,
  type RunningContainer,
  type StartSpec,
} from '../../src/agent-runtime/launcher/container-launcher';
import { makeTestCerts } from './support/certs';
import {
  startFakeAnthropic,
  type FakeAnthropic,
} from './support/fake-anthropic';

const IMAGE = process.env.AGENT_TEST_IMAGE ?? 'agent-container:compose-test';
const INSTANCE = 'docker-test';
const LABEL = `tryyourideas.flow-engine=${INSTANCE}`;
const MODEL_KEY = 'sk-ant-DOCKER-TEST-KEY';

const docker = (...args: string[]) =>
  execFileSync('docker', args, { encoding: 'utf-8' }).trim();

function config(runDir: string): AgentConfig {
  return {
    image: IMAGE,
    dockerSocket: '/var/run/docker.sock',
    runDir,
    instance: INSTANCE,
    stepTimeoutSec: 120,
    maxReplyBytes: 100_000,
    memoryBytes: 512 * 1024 * 1024,
    cpus: 1,
    pidsLimit: 256,
    homeTenantUrlTemplate: 'https://{tenant}.example.com',
    iamIssuer: 'https://iam.example.com',
  };
}

const left = () => ({
  containers: docker('ps', '-aq', '--filter', `label=${LABEL}`)
    .split('\n')
    .filter(Boolean),
  networks: docker('network', 'ls', '-q', '--filter', `label=${LABEL}`)
    .split('\n')
    .filter(Boolean),
});

describe(`agent step against ${IMAGE}`, () => {
  let runDir: string;
  let launcher: ContainerLauncher;
  let fake: FakeAnthropic;
  let hostAddress: string;
  let certs: ReturnType<typeof makeTestCerts>;
  const started: RunningContainer[] = [];

  beforeAll(async () => {
    runDir = mkdtempSync(join(tmpdir(), 'engine-docker-'));
    launcher = new ContainerLauncher(config(runDir));
    // Containers reach the host through the gateway of the default bridge.
    hostAddress = docker(
      'network',
      'inspect',
      'bridge',
      '--format',
      '{{(index .IPAM.Config 0).Gateway}}',
    );
    certs = makeTestCerts(hostAddress);
    fake = await startFakeAnthropic(certs);
  });

  afterEach(async () => {
    for (const container of started.splice(0)) {
      await launcher.stop(container).catch(() => undefined);
    }
    fake.reset();
  });

  afterAll(async () => {
    await launcher.removeLeftovers().catch(() => undefined);
    await fake.close();
    rmSync(runDir, { recursive: true, force: true });
  });

  const spec = (over: Partial<StartSpec> = {}): StartSpec => ({
    tenant: 'acme',
    agentId: 'reconciler-v1-0-0',
    description: 'Reconciles invoices',
    systemPrompt: 'You are a test agent.',
    runSecret: 'run-secret-'.padEnd(64, 'f'),
    apiKey: MODEL_KEY,
    model: 'claude-x',
    baseUrl: `https://${hostAddress}:${fake.port}`,
    // The run folder is read-only to the container; the fake's CA goes in it.
    extraFiles: { 'ca.pem': certs.ca },
    extraEnv: { NODE_EXTRA_CA_CERTS: '/run/agent/ca.pem' },
    maxRunSec: 120,
    debug: false,
    ...over,
  });
  const start = async (over: Partial<StartSpec> = {}) => {
    const container = await launcher.start(spec(over));
    started.push(container);
    return container;
  };
  const noAbort = () => new AbortController().signal;

  it('starts, becomes ready and answers with the scripted reply and a transcript', async () => {
    fake.script({ kind: 'text', text: 'REPLY-FROM-FAKE' });
    const container = await start();
    await waitReady(container.address, {
      timeoutMs: 30_000,
      signal: noAbort(),
    });
    const outcome = await sendMessage({
      baseUrl: container.address,
      secret: spec().runSecret,
      text: 'please reconcile',
      author: 'run input',
      history: [],
      runId: 'run-1',
      nodeId: 'n1',
      signal: noAbort(),
      maxReplyBytes: 100_000,
    });
    expect(outcome.state).toBe('completed');
    if (outcome.state !== 'completed') return;
    expect(outcome.result).toBe('REPLY-FROM-FAKE');
    expect(outcome.messages.length).toBeGreaterThan(0);
  });

  it('runs with the hardening of the design and no secret in its environment', async () => {
    const container = await start();
    const info = (JSON.parse(docker('inspect', container.id)) as unknown[]).at(
      0,
    ) as {
      Config: { User: string; Env: string[]; Labels: Record<string, string> };
      HostConfig: {
        ReadonlyRootfs: boolean;
        CapDrop: string[];
        SecurityOpt: string[];
        Memory: number;
        NanoCpus: number;
        PidsLimit: number;
        Binds: string[];
        Privileged: boolean;
        PortBindings: Record<string, unknown> | null;
        Tmpfs?: Record<string, string> | null;
        RestartPolicy: { Name: string };
      };
    };
    expect(info.Config.User).toMatch(/^\d+:\d+$/);
    expect(info.HostConfig.ReadonlyRootfs).toBe(true);
    expect(info.HostConfig.CapDrop).toEqual(['ALL']);
    expect(info.HostConfig.SecurityOpt).toContain('no-new-privileges');
    expect(info.HostConfig.Memory).toBe(512 * 1024 * 1024);
    expect(info.HostConfig.NanoCpus).toBe(1_000_000_000);
    expect(info.HostConfig.PidsLimit).toBe(256);
    expect(info.HostConfig.Privileged).toBe(false);
    expect(info.HostConfig.RestartPolicy.Name).toBe('no');
    expect(info.HostConfig.Binds).toHaveLength(1);
    expect(info.HostConfig.Binds[0].endsWith(':/run/agent:ro')).toBe(true);
    expect(Object.keys(info.HostConfig.PortBindings ?? {})).toEqual([]);
    expect(Object.keys(info.HostConfig.Tmpfs ?? {})).toEqual([]);
    expect(info.Config.Labels['tryyourideas.flow-engine']).toBe(INSTANCE);
    const env = info.Config.Env.join('\n');
    expect(env).not.toContain(MODEL_KEY);
    expect(env).not.toContain(spec().runSecret);
  });

  it('leaves no container, network or run folder after stop', async () => {
    const container = await start();
    expect(left().containers).toHaveLength(1);
    await launcher.stop(container);
    started.length = 0;
    expect(left()).toEqual({ containers: [], networks: [] });
    expect(existsSync(container.dir)).toBe(false);
    expect(
      readdirSync(runDir).filter((n) => n.startsWith(`${INSTANCE}-`)),
    ).toEqual([]);
  });

  it('removes what a dead process of the instance left, from a new launcher', async () => {
    const container = await start();
    started.length = 0;
    // The "owner" is gone: a new process of the same instance starts clean.
    await new ContainerLauncher(config(runDir)).removeLeftovers();
    expect(left()).toEqual({ containers: [], networks: [] });
    expect(existsSync(container.dir)).toBe(false);
  });

  it('keeps two containers apart: neither reaches the other, the engine reaches both', async () => {
    const a = await start({ agentId: 'a-v1-0-0' });
    const b = await start({ agentId: 'b-v1-0-0' });
    for (const container of [a, b]) {
      await waitReady(container.address, {
        timeoutMs: 30_000,
        signal: noAbort(),
      });
    }
    const probe = (from: RunningContainer, to: RunningContainer) =>
      execFileSync(
        'docker',
        [
          'exec',
          from.id,
          'node',
          '-e',
          `fetch(${JSON.stringify(`${to.address}/readyz`)},{signal:AbortSignal.timeout(3000)}).then(()=>console.log('REACHED'),()=>console.log('BLOCKED'))`,
        ],
        { encoding: 'utf-8' },
      ).trim();
    expect(probe(a, b)).toBe('BLOCKED');
    expect(probe(b, a)).toBe('BLOCKED');
  });

  it('fails readiness with MODEL_AUTH_FAILED when the model refuses the key', async () => {
    fake.probeStatus(401);
    const container = await start();
    await expect(
      waitReady(container.address, { timeoutMs: 30_000, signal: noAbort() }),
    ).rejects.toMatchObject({ code: 'MODEL_AUTH_FAILED' });
  });

  it('ends input_required when the model asks for input', async () => {
    fake.script({
      kind: 'tool',
      name: 'request_input',
      input: { question: 'Which invoice?' },
    });
    const container = await start();
    await waitReady(container.address, {
      timeoutMs: 30_000,
      signal: noAbort(),
    });
    const outcome = await sendMessage({
      baseUrl: container.address,
      secret: spec().runSecret,
      text: 'reconcile',
      author: 'run input',
      history: [],
      runId: 'run-2',
      nodeId: 'n1',
      signal: noAbort(),
      maxReplyBytes: 100_000,
    });
    expect(outcome.state).toBe('input_required');
  });
});
