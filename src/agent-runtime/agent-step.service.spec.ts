import { createCipheriv, randomBytes } from 'node:crypto';
import { Logger } from '@nestjs/common';
import type { EngineConfig } from '../config/config';
import type { ConversationEntry } from '../graph/agent-step.port';
import { A2aError, type A2aOutcome } from './a2a-client';
import {
  AgentStepError,
  AgentStepService,
  type AgentRow,
  type LlmConfigRow,
  type StepContext,
} from './agent-step.service';
import { PromptFetchError } from './home-prompt.client';
import { SigningError } from './agent-signer';
import type {
  RunningContainer,
  StartSpec,
} from './launcher/container-launcher';

const KEY = Buffer.alloc(32, 9);
const encrypt = (plain: string) => {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', KEY, iv);
  const data = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  return [iv, cipher.getAuthTag(), data]
    .map((b) => b.toString('base64'))
    .join(':');
};

const SECRETS = {
  modelKey: 'sk-MODEL-KEY-VALUE',
  token: 'TOKEN-VALUE-XYZ',
  prompt: 'You review {{topic}} PROMPT-TEXT-MARKER',
  topic: 'STATE-VALUE-MARKER',
  reply: 'REPLY-TEXT-MARKER',
  reason: 'REJECT-REASON-MARKER',
  conversation: 'CONVERSATION-MARKER',
};

const agentRow = (over: Partial<AgentRow> = {}): AgentRow => ({
  name: 'helper',
  iamName: 'fabcde-helper',
  description: 'Helps',
  status: 'registered',
  subject: 'agent:acme:helper',
  kid: 'kid-1',
  keyVersion: 1,
  promptVersion: 3,
  llmConfigId: 'cfg-1',
  llmBaseUrl: null,
  llmModel: 'claude-haiku-5-5',
  ...over,
});
const llmRow = (over: Partial<LlmConfigRow> = {}): LlmConfigRow => ({
  id: 'cfg-1',
  baseUrl: null,
  encryptedApiKey: encrypt(SECRETS.modelKey),
  ...over,
});

const ctx: StepContext = {
  schemaName: 'tenant_acme',
  jobId: 'job-1',
  runId: 'run-1',
  graphId: 'graph-1',
  graphVersion: 4,
};
const state = (): Record<string, unknown> => ({
  topic: SECRETS.topic,
  messages: [
    {
      role: 'user',
      name: 'run input',
      content: [{ type: 'text', text: SECRETS.conversation }],
    },
  ] satisfies ConversationEntry[],
});

interface Options {
  agent?: AgentRow | null;
  llm?: LlmConfigRow | null;
  slug?: string | null;
  signer?: () => Promise<string>;
  prompt?: () => Promise<{ content: string; version: number }>;
  ready?: () => Promise<void>;
  send?: () => Promise<A2aOutcome>;
  start?: () => Promise<void>;
  stop?: () => Promise<void>;
  agentConfig?: Partial<NonNullable<EngineConfig['agent']>> | null;
}

function harness(o: Options = {}) {
  const calls: string[] = [];
  const started: StartSpec[] = [];
  const sent: Array<Record<string, unknown>> = [];
  let stopped = 0;
  const container: RunningContainer = {
    id: 'ctr-1',
    name: 'agent-1',
    networkId: 'net-1',
    dir: '/tmp/x',
    address: 'http://172.30.0.2:8080',
  };
  const config = {
    tenantSecretKey: KEY,
    iamUrl: 'https://iam.example.com',
    iamHttpTimeoutMs: 1000,
    agent:
      o.agentConfig === null
        ? null
        : {
            image: 'sha256:image',
            stepTimeoutSec: 300,
            maxReplyBytes: 1000,
            homeTenantUrlTemplate: 'https://{tenant}.example.com',
            iamIssuer: 'https://iam.example.com',
            ...o.agentConfig,
          },
  } as unknown as EngineConfig;
  const service = new AgentStepService({
    config,
    store: {
      agent: () => {
        calls.push('read agent');
        return Promise.resolve(o.agent === undefined ? agentRow() : o.agent);
      },
      llmConfig: () => {
        calls.push('read llm');
        return Promise.resolve(o.llm === undefined ? llmRow() : o.llm);
      },
    },
    registry: {
      findSlug: () => Promise.resolve(o.slug === undefined ? 'acme' : o.slug),
    },
    signer: {
      accessTokenFor: async () => {
        calls.push('token');
        return o.signer ? o.signer() : SECRETS.token;
      },
    },
    launcher: {
      start: async (spec: StartSpec) => {
        calls.push('start');
        started.push(spec);
        if (o.start) await o.start();
        return container;
      },
      stop: async () => {
        calls.push('stop');
        stopped += 1;
        if (o.stop) await o.stop();
      },
      removeLeftovers: () => Promise.resolve(),
    },
    http: {
      fetchPrompt: async () => {
        calls.push('prompt');
        return o.prompt ? o.prompt() : { content: SECRETS.prompt, version: 3 };
      },
      waitReady: async () => {
        calls.push('ready');
        await o.ready?.();
      },
      sendMessage: async (a) => {
        calls.push('send');
        sent.push(a);
        return o.send
          ? o.send()
          : {
              state: 'completed',
              result: SECRETS.reply,
              messages: [
                {
                  role: 'agent',
                  content: [{ type: 'text', text: SECRETS.reply }],
                },
                {
                  role: 'user',
                  content: [
                    { type: 'tool_result', tool_use_id: 'u', content: 'ok' },
                  ],
                },
              ],
            };
      },
    },
  });
  return { service, calls, started, sent, stopped: () => stopped };
}

const logLines: string[] = [];
beforeEach(() => {
  logLines.length = 0;
  for (const level of ['log', 'warn', 'error', 'debug', 'verbose'] as const) {
    jest
      .spyOn(Logger.prototype, level)
      .mockImplementation((...args: unknown[]) => {
        logLines.push(
          args
            .map((a) =>
              a instanceof Error ? a.message + (a.stack ?? '') : String(a),
            )
            .join(' '),
        );
      });
  }
});
afterEach(() => jest.restoreAllMocks());

const run = (
  h: ReturnType<typeof harness>,
  signal = new AbortController().signal,
) => h.service.run(ctx, 'n1', state(), signal);

describe('AgentStepService: the step', () => {
  it('runs the steps in order and returns the reply and the marked messages', async () => {
    const h = harness();
    const result = await run(h);
    expect(h.calls).toEqual([
      'read agent',
      'read llm',
      'token',
      'prompt',
      'start',
      'ready',
      'send',
      'stop',
    ]);
    expect(result.reply).toBe(SECRETS.reply);
    expect(result.messages).toEqual([
      {
        role: 'agent',
        name: 'helper',
        node: 'n1',
        content: [{ type: 'text', text: SECRETS.reply }],
      },
      {
        role: 'user',
        node: 'n1',
        content: [{ type: 'tool_result', tool_use_id: 'u', content: 'ok' }],
      },
    ]);
  });

  it('starts the container with the filled prompt, the decrypted key and the recorded model', async () => {
    const h = harness({
      agent: agentRow({ llmBaseUrl: 'https://gw.example.com' }),
      llm: llmRow({ baseUrl: 'https://gw.example.com' }),
    });
    await run(h);
    const spec = h.started[0];
    expect(spec).toMatchObject({
      tenant: 'acme',
      agentId: 'fabcde-helper-v4-0-0',
      description: 'Helps',
      apiKey: SECRETS.modelKey,
      model: 'claude-haiku-5-5',
      baseUrl: 'https://gw.example.com',
      maxRunSec: 360,
    });
    expect(spec.systemPrompt).toBe(
      `You review <state name="topic">${SECRETS.topic}</state> PROMPT-TEXT-MARKER`,
    );
    expect(spec.runSecret).toMatch(/^[0-9a-f]{64}$/);
  });

  it('gives the container the conversation as history and message', async () => {
    const h = harness();
    await run(h);
    expect(h.sent[0]).toMatchObject({
      baseUrl: 'http://172.30.0.2:8080',
      text: SECRETS.conversation,
      author: 'run input',
      history: [],
      runId: 'run-1',
      nodeId: 'n1',
      maxReplyBytes: 1000,
    });
    expect(h.sent[0].secret).toBe(h.started[0].runSecret);
  });

  it('does nothing and says so when agent nodes are not enabled', async () => {
    const h = harness({ agentConfig: null });
    await expect(run(h)).rejects.toMatchObject({
      code: 'DISABLED',
      message: 'agent nodes are not enabled',
    });
    expect(h.calls).toEqual([]);
  });
});

describe('AgentStepService: every failure ends with the container stopped once and a code', () => {
  const cases: Array<[string, Options, string]> = [
    ['agent row missing', { agent: null }, 'AGENT_NOT_REGISTERED'],
    [
      'agent not registered',
      { agent: agentRow({ status: 'retiring' }) },
      'AGENT_NOT_REGISTERED',
    ],
    [
      'nothing recorded at publish',
      { agent: agentRow({ promptVersion: null, llmModel: null }) },
      'REPUBLISH_REQUIRED',
    ],
    ['model configuration gone', { llm: null }, 'LLM_CONFIG_MISSING'],
    [
      'base url changed',
      { llm: llmRow({ baseUrl: 'https://other.example.com' }) },
      'REPUBLISH_REQUIRED',
    ],
    [
      'key unreadable',
      { llm: llmRow({ encryptedApiKey: 'bad:bad:bad' }) },
      'LLM_KEY_UNREADABLE',
    ],
    ['tenant unknown', { slug: null }, 'TENANT_UNKNOWN'],
    [
      'login refused',
      {
        signer: () =>
          Promise.reject(
            new SigningError('iam refused the login (HTTP 401)', 401),
          ),
      },
      'LOGIN_FAILED',
    ],
    [
      'prompt refused',
      {
        prompt: () =>
          Promise.reject(
            new PromptFetchError('home refused the prompt (HTTP 404)', 404),
          ),
      },
      'PROMPT_FETCH_FAILED',
    ],
    [
      'prompt version differs',
      { prompt: () => Promise.resolve({ content: 'x', version: 9 }) },
      'PROMPT_VERSION_MISMATCH',
    ],
    [
      'prompt variable without value',
      {
        prompt: () => Promise.resolve({ content: 'a {{missing}}', version: 3 }),
      },
      'PROMPT_VARIABLE',
    ],
    [
      'never ready',
      { ready: () => Promise.reject(new A2aError('x', 'NOT_READY')) },
      'NOT_READY',
    ],
    [
      'model key refused',
      { ready: () => Promise.reject(new A2aError('x', 'MODEL_AUTH_FAILED')) },
      'MODEL_AUTH_FAILED',
    ],
    [
      'agent asks for input',
      { send: () => Promise.resolve({ state: 'input_required' }) },
      'INPUT_REQUIRED',
    ],
    [
      'agent rejects',
      { send: () => Promise.resolve({ state: 'rejected' }) },
      'AGENT_REJECTED',
    ],
    [
      'agent fails',
      {
        send: () =>
          Promise.resolve({ state: 'failed', code: 'MODEL_UNAVAILABLE' }),
      },
      'MODEL_UNAVAILABLE',
    ],
    [
      'agent fails without a code',
      { send: () => Promise.resolve({ state: 'failed', code: null }) },
      'FAILED',
    ],
    [
      'agent canceled',
      { send: () => Promise.resolve({ state: 'canceled', code: null }) },
      'CANCELED',
    ],
    [
      'reply too large',
      { send: () => Promise.reject(new A2aError('x', 'REPLY_TOO_LARGE')) },
      'REPLY_TOO_LARGE',
    ],
    [
      'call fails',
      { send: () => Promise.reject(new A2aError('x', 'UNREACHABLE')) },
      'UNREACHABLE',
    ],
    [
      'unexpected error',
      { send: () => Promise.reject(new Error(`boom ${SECRETS.token}`)) },
      'INTERNAL',
    ],
  ];

  it.each(cases)('%s', async (_name, options, code) => {
    const h = harness(options);
    const error = await run(h).catch((e) => e as unknown);
    expect(error).toBeInstanceOf(AgentStepError);
    expect((error as AgentStepError).code).toBe(code);
    const reachedContainer = h.calls.includes('start');
    expect(h.stopped()).toBe(reachedContainer ? 1 : 0);
  });

  it('names the variable of a missing prompt variable, and the input question message', async () => {
    const h = harness({
      prompt: () => Promise.resolve({ content: '{{missing}}', version: 3 }),
    });
    await expect(run(h)).rejects.toThrow(/missing/);
    const h2 = harness({
      send: () => Promise.resolve({ state: 'input_required' }),
    });
    await expect(run(h2)).rejects.toThrow(
      'the agent asked for input, which is not supported yet',
    );
  });

  it('times out as STEP_TIMEOUT and stops the container', async () => {
    const h = harness({
      agentConfig: { stepTimeoutSec: 0.05 },
      ready: () => new Promise(() => undefined),
    });
    await expect(run(h)).rejects.toMatchObject({ code: 'STEP_TIMEOUT' });
    expect(h.stopped()).toBe(1);
  });

  it('stops as ABORTED when the caller aborts, also while the container is starting', async () => {
    const controller = new AbortController();
    const h = harness({
      start: () => {
        controller.abort();
        return Promise.resolve();
      },
      ready: () => Promise.reject(new A2aError('stopped', 'ABORTED')),
    });
    await expect(run(h, controller.signal)).rejects.toMatchObject({
      code: 'ABORTED',
    });
    expect(h.stopped()).toBe(1);
  });

  it('handles the rejection of a read that fails after the step was already aborted', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    try {
      const controller = new AbortController();
      controller.abort();
      const h = harness();
      // the read rejects later than the abort
      (h.service as unknown as { store: unknown }).store = {
        agent: () =>
          new Promise((_, reject) =>
            setTimeout(() => reject(new Error('db down')), 10),
          ),
        llmConfig: () => Promise.resolve(null),
      };
      await expect(run(h, controller.signal)).rejects.toMatchObject({
        code: 'ABORTED',
      });
      await new Promise((r) => setTimeout(r, 50));
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('still reports the step failure when removing the container fails', async () => {
    const h = harness({
      send: () => Promise.resolve({ state: 'rejected' }),
      stop: () => Promise.reject(new Error('busy')),
    });
    await expect(run(h)).rejects.toMatchObject({ code: 'AGENT_REJECTED' });
  });
});

describe('AgentStepService: logs and errors hold no secret', () => {
  const markers = Object.values(SECRETS);
  const failing: Options[] = [
    {
      signer: () =>
        Promise.reject(
          new SigningError('iam refused the login (HTTP 401)', 401),
        ),
    },
    {
      prompt: () =>
        Promise.reject(
          new PromptFetchError('home refused the prompt (HTTP 404)', 404),
        ),
    },
    { send: () => Promise.resolve({ state: 'rejected' }) },
    {
      send: () =>
        Promise.reject(
          new Error(
            `${SECRETS.token} ${SECRETS.prompt} ${SECRETS.reply} ${SECRETS.reason}`,
          ),
        ),
    },
    {
      prompt: () =>
        Promise.resolve({
          content: `{{missing}} ${SECRETS.prompt}`,
          version: 3,
        }),
    },
    {},
  ];

  it.each(failing.map((o, i) => [i, o] as const))(
    'case %s',
    async (_i, options) => {
      const h = harness(options);
      const error = await run(h).catch((e) => e as Error);
      const text = [
        ...logLines,
        error instanceof Error ? error.message : '',
      ].join('\n');
      for (const marker of markers) {
        // the state value is data the flow supplied, the others are secrets or model text
        expect(text).not.toContain(marker);
      }
      expect(text).not.toMatch(/sk-ant|Bearer /);
    },
  );

  it('logs run, node, agent, container, image, duration and outcome; the failing call and status on failure', async () => {
    const ok = harness();
    await run(ok);
    const line = logLines.join('\n');
    for (const part of [
      'run-1',
      'n1',
      'fabcde-helper-v4-0-0',
      'ctr-1',
      'sha256:image',
      'outcome=completed',
    ]) {
      expect(line).toContain(part);
    }
    expect(line).toMatch(/duration=\d+/);

    logLines.length = 0;
    const bad = harness({
      prompt: () => Promise.reject(new PromptFetchError('x', 404)),
    });
    await run(bad).catch(() => undefined);
    const failure = logLines.join('\n');
    expect(failure).toContain('outcome=PROMPT_FETCH_FAILED');
    expect(failure).toContain('call=prompt');
    expect(failure).toContain('status=404');
  });

  it('writes trace lines only when NUXT_ADD_DEBUG_LOGS is true', async () => {
    const previous = process.env.NUXT_ADD_DEBUG_LOGS;
    try {
      process.env.NUXT_ADD_DEBUG_LOGS = 'false';
      await run(harness());
      expect(logLines.filter((l) => l.includes('[debug]'))).toEqual([]);
      process.env.NUXT_ADD_DEBUG_LOGS = 'true';
      logLines.length = 0;
      await run(harness());
      expect(logLines.some((l) => l.includes('[debug]'))).toBe(true);
    } finally {
      if (previous === undefined) delete process.env.NUXT_ADD_DEBUG_LOGS;
      else process.env.NUXT_ADD_DEBUG_LOGS = previous;
    }
  });
});
