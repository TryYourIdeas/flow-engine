import { WorkerRunnerService } from './worker-runner.service';
import type {
  AgentStepService,
  StepContext,
} from '../agent-runtime/agent-step.service';
import { AgentStepError } from '../agent-runtime/agent-step.service';
import type { AgentStepResult } from '../graph/agent-step.port';
import type { WorkerData, WorkerMessage } from './worker-messages.types';
import type { GraphDefinition } from '../graph/graph-definition.types';

describe('WorkerRunnerService', () => {
  const llmOnlyDefinition: GraphDefinition = {
    entryNodeId: 'llm-1',
    nodes: [
      {
        id: 'llm-1',
        type: 'llm',
        data: {
          systemPrompt: 'test',
          provider: 'anthropic',
          model: 'claude-test',
          temperature: 0.5,
        },
      },
    ],
    edges: [],
    stateSchema: { fields: [] },
  };

  it('streams token messages then a done message', async () => {
    const service = new WorkerRunnerService();
    const messages: string[] = [];

    for await (const message of service.run({
      kind: 'start',
      runId: 'wr-run-1',
      schemaName: 'tenant_test_worker_runner',
      definition: llmOnlyDefinition,
      input: { input: 'hi' },
    })) {
      messages.push(message.kind);
    }

    expect(messages[messages.length - 1]).toBe('done');
    expect(messages.filter((k) => k === 'token').length).toBeGreaterThan(0);
  }, 15000);

  it('surfaces an error message when the definition is unsupported', async () => {
    const invalidDefinition: GraphDefinition = {
      entryNodeId: 'missing',
      nodes: [],
      edges: [],
      stateSchema: { fields: [] },
    };

    const service = new WorkerRunnerService();
    const messages: Array<{ kind: string; message?: string }> = [];

    for await (const message of service.run({
      kind: 'start',
      runId: 'wr-run-2',
      schemaName: 'tenant_test_worker_runner',
      definition: invalidDefinition,
      input: { input: 'hi' },
    })) {
      messages.push(message);
    }

    const lastMessage = messages[messages.length - 1];
    expect(lastMessage.kind).toBe('error');
    expect(lastMessage.message).toContain("Unknown entryNodeId 'missing'");
    expect(messages.some((m) => m.kind === 'done')).toBe(false);
  }, 15000);

  it('posts waiting_for_input and stops when the graph hits a form node', async () => {
    const definition: GraphDefinition = {
      entryNodeId: 'form-1',
      nodes: [
        {
          id: 'form-1',
          type: 'form',
          data: {
            label: 'Approval',
            prompt: 'Approve?',
            assigneeMode: 'launcher',
            fields: [
              {
                key: 'approved',
                label: 'Approved?',
                type: 'boolean',
                required: true,
              },
            ],
          },
        },
      ],
      edges: [],
      stateSchema: { fields: [{ key: 'approved', type: 'boolean' }] },
    };

    const service = new WorkerRunnerService();
    const messages: Array<{ kind: string }> = [];

    for await (const message of service.run({
      kind: 'start',
      runId: `wr-run-3-${Date.now()}`,
      schemaName: 'tenant_test_worker_runner',
      definition,
      input: { input: 'hi' },
    })) {
      messages.push(message);
    }

    expect(messages[messages.length - 1].kind).toBe('waiting_for_input');
    expect(messages.some((m) => m.kind === 'done')).toBe(false);
  }, 15000);

  describe('Agent nodes', () => {
    const agent = (id: string) => ({
      id,
      type: 'agent' as const,
      data: { name: id, description: `${id} agent` },
    });
    const twoAgents: GraphDefinition = {
      entryNodeId: 'a',
      nodes: [agent('a'), agent('b')],
      edges: [{ source: 'a', target: 'b' }],
      stateSchema: { fields: [] },
    };
    const fan: GraphDefinition = {
      entryNodeId: 'a',
      nodes: [agent('a'), agent('b'), agent('c')],
      edges: [
        { source: 'a', target: 'b' },
        { source: 'a', target: 'c' },
      ],
      stateSchema: { fields: [] },
    };
    const reply = (nodeId: string): AgentStepResult => ({
      reply: `reply ${nodeId}.`,
      messages: [
        {
          role: 'agent',
          node: nodeId,
          content: [{ type: 'text', text: `reply ${nodeId}.` }],
        },
      ],
    });
    const data = (
      definition: GraphDefinition,
      over: Partial<WorkerData> = {},
    ): WorkerData =>
      ({
        kind: 'start',
        runId: `wr-agent-${Math.random().toString(36).slice(2, 8)}`,
        schemaName: 'tenant_test_worker_runner',
        jobId: 'job-1',
        graphId: 'graph-1',
        graphVersion: 4,
        definition,
        input: { input: 'hello' },
        ...over,
      }) as WorkerData;
    const collect = async (service: WorkerRunnerService, d: WorkerData) => {
      const out: WorkerMessage[] = [];
      for await (const m of service.run(d)) out.push(m);
      return out;
    };
    const fake = (run: AgentStepService['run']) =>
      ({ run: jest.fn(run) }) as unknown as AgentStepService & {
        run: jest.Mock;
      };

    it('answers each agent step from the main thread and finishes the run', async () => {
      const contexts: StepContext[] = [];
      const states: Array<Record<string, unknown>> = [];
      const steps = fake((ctx, nodeId, state) => {
        contexts.push(ctx);
        states.push(state);
        return Promise.resolve(reply(nodeId));
      });
      const messages = await collect(
        new WorkerRunnerService(steps),
        data(twoAgents),
      );

      expect(messages[messages.length - 1].kind).toBe('done');
      expect(
        messages
          .filter((m) => m.kind === 'token')
          .map((m) => (m as { token: string }).token)
          .join(''),
      ).toBe('reply a.reply b.');
      expect(steps.run.mock.calls.map((c: unknown[]) => c[1])).toEqual([
        'a',
        'b',
      ]);
      expect(contexts[0]).toMatchObject({
        schemaName: 'tenant_test_worker_runner',
        jobId: 'job-1',
        graphId: 'graph-1',
        graphVersion: 4,
      });
      expect(contexts[0].runId).toMatch(/^wr-agent-/);
      expect(
        (states[1].messages as Array<{ node?: string }>).map((m) => m.node),
      ).toEqual([undefined, 'a']);
    }, 20000);

    it('answers steps in flight at the same time independently', async () => {
      let running = 0;
      let peak = 0;
      const steps = fake(async (_ctx, nodeId) => {
        if (nodeId !== 'a') {
          running += 1;
          peak = Math.max(peak, running);
          await new Promise((r) => setTimeout(r, nodeId === 'b' ? 150 : 60));
          running -= 1;
        }
        return reply(nodeId);
      });
      const messages = await collect(new WorkerRunnerService(steps), data(fan));
      expect(messages[messages.length - 1].kind).toBe('done');
      expect(peak).toBe(2);
    }, 20000);

    it('turns a failed step into an error naming the node and the code, never the underlying text', async () => {
      const failing = fake((_ctx, nodeId) =>
        nodeId === 'b'
          ? Promise.reject(
              new AgentStepError(
                'the agent rejected the request',
                'AGENT_REJECTED',
              ),
            )
          : Promise.resolve(reply(nodeId)),
      );
      const messages = await collect(
        new WorkerRunnerService(failing),
        data(twoAgents),
      );
      const last = messages[messages.length - 1] as {
        kind: string;
        message: string;
      };
      expect(last.kind).toBe('error');
      expect(last.message).toContain('"b"');
      expect(last.message).toContain('AGENT_REJECTED');

      const leaking = fake(() =>
        Promise.reject(new Error('SECRET-TOKEN-TEXT')),
      );
      const out = await collect(
        new WorkerRunnerService(leaking),
        data(twoAgents),
      );
      const error = out[out.length - 1] as { kind: string; message: string };
      expect(error.kind).toBe('error');
      expect(error.message).not.toContain('SECRET-TOKEN-TEXT');
    }, 20000);

    it('aborts and waits for steps still running when the run ends', async () => {
      let sawAbort = false;
      let cleaned = false;
      const steps = fake((_ctx, nodeId, _state, signal) => {
        if (nodeId === 'a') return Promise.resolve(reply('a'));
        if (nodeId === 'b')
          return Promise.reject(new AgentStepError('boom', 'AGENT_REJECTED'));
        return new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => {
            sawAbort = true;
            setTimeout(() => {
              cleaned = true;
              reject(new AgentStepError('stopped', 'ABORTED'));
            }, 50);
          });
        });
      });
      const messages = await collect(new WorkerRunnerService(steps), data(fan));
      expect(messages[messages.length - 1].kind).toBe('error');
      expect(sawAbort).toBe(true);
      expect(cleaned).toBe(true);
    }, 20000);

    it('shutdown aborts running steps and waits until they have cleaned up', async () => {
      let aborted = false;
      let cleaned = false;
      let started!: () => void;
      const stepStarted = new Promise<void>((r) => (started = r));
      const steps = fake((_ctx, _node, _state, signal) => {
        started();
        return new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => {
            aborted = true;
            setTimeout(() => {
              cleaned = true;
              reject(new AgentStepError('stopped', 'ABORTED'));
            }, 50);
          });
        });
      });
      const service = new WorkerRunnerService(steps);
      const running = collect(service, data(twoAgents));
      await stepStarted;
      await service.shutdown();
      expect(aborted).toBe(true);
      expect(cleaned).toBe(true);
      const messages = await running;
      expect(messages[messages.length - 1].kind).toBe('error');
    }, 20000);

    it('refuses a run that starts after shutdown, without starting any step', async () => {
      const steps = fake(() => Promise.resolve(reply('a')));
      const service = new WorkerRunnerService(steps);
      await service.shutdown();
      const messages = await collect(service, data(twoAgents));
      expect(messages).toEqual([
        { kind: 'error', message: 'the engine is shutting down' },
      ]);
      expect(steps.run.mock.calls).toHaveLength(0);
    }, 20000);

    it('says agent nodes are not enabled when there is no step service', async () => {
      const messages = await collect(
        new WorkerRunnerService(),
        data(twoAgents),
      );
      const last = messages[messages.length - 1] as {
        kind: string;
        message: string;
      };
      expect(last.kind).toBe('error');
      expect(last.message).toContain('agent nodes are not enabled');
    }, 20000);

    it('fails a step of a job without a flow version', async () => {
      const steps = fake((_ctx, nodeId) => Promise.resolve(reply(nodeId)));
      const messages = await collect(
        new WorkerRunnerService(steps),
        data(twoAgents, { graphVersion: null }),
      );
      const last = messages[messages.length - 1] as {
        kind: string;
        message: string;
      };
      expect(last.kind).toBe('error');
      expect(last.message).toContain('flow version');
      expect(steps.run.mock.calls).toHaveLength(0);
    }, 20000);
  });
});
